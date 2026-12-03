globalThis.FacingEdits = (() => {
  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const gaps = /[^\S\n]+/gu;
  const chineseWords = new Intl.Segmenter('zh-Hans', { granularity: 'word' });

  function difference(before, after) {
    const a = [...graphemes.segment(before)];
    const b = [...graphemes.segment(after)];
    let first = 0;
    let last = 0;
    while (first < Math.min(a.length, b.length) && a[first].segment === b[first].segment) first++;
    while (last < Math.min(a.length, b.length) - first &&
      a[a.length - 1 - last].segment === b[b.length - 1 - last].segment) last++;
    if (first === a.length && first === b.length) return null;
    const start = a[first]?.index ?? before.length;
    const end = a[a.length - last]?.index ?? before.length;
    const newStart = b[first]?.index ?? after.length;
    const newEnd = b[b.length - last]?.index ?? after.length;
    return { start, end, removed: before.slice(start, end), added: after.slice(newStart, newEnd) };
  }

  function fromSelection(before, after, hint) {
    if (!hint || hint.start > hint.end) return null;
    const { start, end } = hint;
    const left = before.slice(0, start);
    const right = before.slice(end);
    if (!after.startsWith(left) || !after.endsWith(right) || after.length < left.length + right.length) return null;
    const added = after.slice(left.length, after.length - right.length);
    const removed = before.slice(start, end);
    if (added === removed) return null;
    const precise = difference(removed, added);
    return { ...precise, start: start + precise.start, end: start + precise.end };
  }

  function changes(before, after, selected) {
    const entire = selected || difference(before, after);
    if (!entire) return [];
    const tokens = text => text.match(/[A-Za-z0-9]+|\p{Script=Han}|\s+|./gsu) || [];
    const left = tokens(entire.removed);
    const right = tokens(entire.added);
    if (!left.length || !right.length || left.length * right.length > 40000) return [entire];
    const width = right.length + 1;
    const lengths = new Uint16Array((left.length + 1) * width);
    for (let i = left.length - 1; i >= 0; i--) {
      for (let j = right.length - 1; j >= 0; j--) {
        lengths[i * width + j] = left[i] === right[j] ? 1 + lengths[(i + 1) * width + j]
          : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
      }
    }
    const islands = [];
    let i = 0, j = 0, oldAt = 0, newAt = 0;
    while (i < left.length && j < right.length) {
      if (left[i] === right[j]) {
        const island = { oldAt, newAt, text: '' };
        while (i < left.length && j < right.length && left[i] === right[j]) {
          oldAt += left[i].length;
          newAt += right[j].length;
          island.text += left[i];
          i++;
          j++;
        }
        if (/[A-Za-z0-9]{4}|(?:\p{Script=Han}){3}/u.test(island.text)) islands.push(island);
      } else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) {
        oldAt += left[i++].length;
      } else {
        newAt += right[j++].length;
      }
    }
    if (!islands.length) return [entire];
    const out = [];
    let oldStart = 0, newStart = 0;
    for (const island of [...islands, { oldAt: entire.removed.length, newAt: entire.added.length, text: '' }]) {
      const local = difference(entire.removed.slice(oldStart, island.oldAt), entire.added.slice(newStart, island.newAt));
      if (local) out.push({ ...local, start: entire.start + oldStart + local.start, end: entire.start + oldStart + local.end });
      oldStart = island.oldAt + island.text.length;
      newStart = island.newAt + island.text.length;
    }
    return out;
  }

  function completeChineseWords(before, after, edits) {
    if (!edits.some(edit => /\p{Script=Han}/u.test(edit.removed) && !/[\p{L}\p{N}]/u.test(edit.added))) return after;
    const words = [...chineseWords.segment(before)].filter(word =>
      word.isWordLike && /^\p{Script=Han}{2,}$/u.test(word.segment));
    const cutsWord = (word, offset) => word.index < offset && offset < word.index + word.segment.length;
    const ranges = edits.map(edit => ({ start: edit.start, end: edit.end, replacement: edit.added }));
    let completed = false;
    for (const [index, edit] of edits.entries()) {
      if (edit.start === edit.end || /[\p{L}\p{N}]/u.test(edit.added)) continue;
      const { start, end } = edit;
      const prefix = words.find(word => cutsWord(word, start));
      const suffix = words.find(word => cutsWord(word, end));
      if (edit.added && prefix && prefix === suffix) continue;
      const leftEnd = prefix ? Math.min(end, prefix.index + prefix.segment.length) : start;
      const rightStart = suffix ? Math.max(leftEnd, suffix.index) : end;
      if (leftEnd === start && rightStart === end) continue;
      ranges[index].replacement = before.slice(start, leftEnd) + edit.added + before.slice(rightStart, end);
      completed = true;
    }
    return completed ? applyRanges(before, ranges) ?? after : after;
  }

  function layoutOnly(edit) {
    return !edit.removed.replace(gaps, '') && !edit.added.replace(gaps, '') &&
      !edit.removed.includes('\n') && !edit.added.includes('\n');
  }

  function sentenceUnits(text, language) {
    const sentences = new Intl.Segmenter(language, { granularity: 'sentence' });
    return [...text.matchAll(/[^\n]+/g)].flatMap(line => {
      // Company abbreviations can occur mid-sentence in either language.
      const masked = line[0].replace(/\b(?:Pte|Ltd|Inc|Corp|Co|Mr|Mrs|Ms|Dr|Prof|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.(?=[\s*_\d]*[\p{L}\p{N}])/giu,
        value => value.slice(0, -1) + '_');
      const result = [];
      for (const { segment, index } of sentences.segment(masked)) {
        const value = line[0].slice(index, index + segment.length);
        if (!/[\p{L}\p{N}]/u.test(value) && result.length) result.at(-1).text += value;
        else result.push({ start: line.index + index, text: value });
      }
      return result;
    });
  }

  function protectedTokens(text) {
    const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    const counts = new Map();
    const add = value => counts.set(value, (counts.get(value) || 0) + 1);
    const addDate = (year, month, day) => {
      add('date:' + [Number(year), Number(month), Number(day)].join('-'));
      return ' ';
    };
    const month = name => months.indexOf(name.slice(0, 3).toLowerCase()) + 1;
    text = text.replace(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g,
      (_, year, m, day) => addDate(year, m, day));
    text = text.replace(/\b(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})\b/g,
      (_, year, m, day) => addDate(year, m, day));
    text = text.replace(/\b(Jan\w*|Feb\w*|Mar\w*|Apr\w*|May|Jun\w*|Jul\w*|Aug\w*|Sep\w*|Oct\w*|Nov\w*|Dec\w*)\.?\s*(\d{1,2})(?:st|nd|rd|th)?(?:\s*,\s*|\s+)(\d{4})\b/gi,
      (_, name, day, year) => addDate(year, month(name), day));
    text = text.replace(/\b(\d{1,2})\s+(Jan\w*|Feb\w*|Mar\w*|Apr\w*|May|Jun\w*|Jul\w*|Aug\w*|Sep\w*|Oct\w*|Nov\w*|Dec\w*)\.?\s+(\d{4})\b/gi,
      (_, day, name, year) => addDate(year, month(name), day));
    const names = text.match(/(?:\b[A-Z][\w&'’.-]*[ \t]+){1,8}(?:Ltd|Limited|Inc|LLC|Corp|GmbH)\b/g) || [];
    names.forEach(value => add('name:' + value.toLowerCase().replace(/[.'’]/g, '').replace(/\bltd\b/g, 'limited')));
    const other = text.match(/\d{1,3}(?:[,，]\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|[☐☑☒]/g) || [];
    other.forEach(value => add(value.replace(/[,，]/g, '')));
    return counts;
  }

  function revisionContext(before, target, edits, from, to) {
    const source = sentenceUnits(before, from);
    const translated = sentenceUnits(target, to);
    const changed = source.map(({ start, text }) => {
      const head = start + text.length - text.trimStart().length;
      const end = start + text.trimEnd().length;
      return edits.some(edit => edit.start === edit.end
        ? start <= edit.start && edit.start <= start + text.length
        : edit.start < end && head < edit.end);
    });
    if (!source.length || source.length !== translated.length || !changed.includes(true)) return null;
    const first = changed.indexOf(true);
    const last = changed.lastIndexOf(true);
    const left = translated[first].start;
    const right = translated[last].start + translated[last].text.length;
    return {
      prefix: target.slice(0, left).trimEnd(),
      suffix: target.slice(right).trimStart(),
      middle: translated.slice(first, last + 1).filter((_, index) => !changed[first + index]).map(item => item.text),
    };
  }

  function revisionResult(before, after, target, edits, context, answer) {
    const reject = reason => ({ reason });
    const sourceOld = protectedTokens(before);
    const sourceNew = protectedTokens(after);
    if (answer?.status === 'unchanged') {
      const paragraphs = value => value.split(/\n{2,}/u).map(text => text.trim()).filter(Boolean);
      const lines = paragraphs(after);
      const newParagraph = lines.length > paragraphs(before).length &&
        lines.some(line => /[\p{L}\p{N}]/u.test(line) && !before.includes(line));
      if (newParagraph) return reject('源文增加了独立段落，请同步新增段落。');
      const facts = new Set([...sourceOld.keys(), ...sourceNew.keys()]);
      return [...facts].every(value => sourceOld.get(value) === sourceNew.get(value))
        ? { text: target } : reject('源文中的数字、日期、名称或复选框已经改变，不能保留原译文。');
    }

    const revised = answer?.text;
    if (answer?.status !== 'revised' || typeof revised !== 'string' || !revised.trim() ||
        revised === target || /[\u0000\r]/u.test(revised)) {
      return reject('未返回有效的修订译文。');
    }
    if (context) {
      const { prefix, suffix, middle } = context;
      if (!revised.startsWith(prefix) || !revised.endsWith(suffix) ||
          revised.length < prefix.length + suffix.length) {
        return reject('修订改动了范围外的相邻句。');
      }
      const interior = revised.slice(prefix.length, revised.length - suffix.length);
      let position = 0;
      for (const sentence of middle) {
        const index = interior.indexOf(sentence, position);
        if (index < 0) return reject('修订改动了未编辑的句子。');
        position = index + sentence.length;
      }
    }
    const touched = edits.reduce((total, edit) => total + edit.removed.length + edit.added.length, 0);
    const changed = changes(target, revised).reduce((total, edit) =>
      total + edit.removed.length + edit.added.length, 0);
    if (changed > Math.max(80, touched * 9 + 36)) return reject('改动范围过大。');

    const targetOld = protectedTokens(target);
    const targetNew = protectedTokens(revised);
    for (const [value, count] of targetOld) {
      const retained = sourceNew.get(value) || 0;
      if (retained && (targetNew.get(value) || 0) < Math.min(count, retained)) {
        return reject('修订遗漏了原文保留的数字、日期、名称或复选框。');
      }
    }
    for (const [value, count] of targetNew) {
      const introduced = (sourceNew.get(value) || 0) - (sourceOld.get(value) || 0);
      if (count > (targetOld.get(value) || 0) + Math.max(0, introduced)) {
        return reject('修订增加了源文没有新增的数字、日期、名称或复选框。');
      }
    }
    return { text: revised };
  }

  function numericRange(before, after, target, edit) {
    const numbers = value => [...value.matchAll(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g)];
    const enclosing = (value, start, end) => numbers(value).find(match =>
      match.index <= start && match.index + match[0].length >= end);
    const old = enclosing(before, edit.start, edit.end);
    const revised = enclosing(after, edit.start, edit.start + edit.added.length);
    if (!old || !revised || old.index !== revised.index) return null;
    if (before.slice(old.index + old[0].length) !== after.slice(revised.index + revised[0].length)) return null;
    const sameNumber = match => match[0] === old[0];
    if (numbers(before).filter(sameNumber).length !== 1) return null;
    const matches = numbers(target).filter(sameNumber);
    if (matches.length !== 1) return null;
    const start = matches[0].index;
    return { start, end: start + old[0].length, replacement: revised[0] };
  }

  function localPlan(before, after, target, edit, targetLang) {
    if (layoutOnly(edit)) return { value: target };
    if (!edit.added.includes('\n') && !edit.removed.includes('\n') &&
        before.replace(/[*~]/g, '') === after.replace(/[*~]/g, '')) return { value: target };
    if (!after.trim()) return { value: '' };
    if (target === before) {
      if (edit.removed.replace(/\s/gu, '') === edit.added.replace(/\s/gu, '')) return { value: after };
    }
    if (!target.trim()) return { translate: after, full: true };
    const number = numericRange(before, after, target, edit);
    if (number) return { range: number };
    if (!edit.removed && !edit.added.trim() && (edit.start === before.length || edit.start === 0)) {
      return { value: edit.start === 0 ? edit.added + target : target + edit.added };
    }
    if (!edit.removed.trim() && !edit.added.trim()) {
      const language = targetLang === 'en' ? 'zh' : 'en';
      const sentenceEnds = (text, lang) => [...new Intl.Segmenter(lang, { granularity: 'sentence' }).segment(text)]
        .map(({ segment, index }) => index + segment.trimEnd().length);
      const source = sentenceEnds(before, language);
      const destination = sentenceEnds(target, targetLang);
      const i = source.findIndex(at => at <= edit.start && !before.slice(at, edit.end).trim());
      const delta = (edit.added.match(/\n/g) || []).length - (edit.removed.match(/\n/g) || []).length;
      if (i >= 0 && i < source.length - 1 && source.length === destination.length) {
        const at = destination[i];
        if (delta > 0) return { value: target.slice(0, at) + '\n'.repeat(delta) + target.slice(at) };
        const gap = target.slice(at).match(/^\s*/u)[0];
        if ((gap.match(/\n/g) || []).length >= -delta) {
          let remaining = -delta;
          const replacement = gap.replace(/\n/g, mark => remaining-- > 0 ? '' : mark);
          return { value: target.slice(0, at) + replacement + target.slice(at + gap.length) };
        }
      }
    }
    return null;
  }

  function applyRanges(target, ranges) {
    let end = 0;
    let previousStart = -1;
    let result = '';
    for (const range of ranges.sort((a, b) => a.start - b.start)) {
      if (range.start < end || range.start === previousStart) return null;
      result += target.slice(end, range.start) + range.replacement;
      end = range.end;
      previousStart = range.start;
    }
    return result + target.slice(end);
  }

  return { difference, fromSelection, changes, completeChineseWords, localPlan, revisionContext, revisionResult, applyRanges };
})();
