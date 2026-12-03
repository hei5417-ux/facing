/* The source tree is immutable. Each output node owns a disjoint slice of it. */
globalThis.FacingFlow = (() => {
  const characters = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const epsilon = 0.5;

  function boundaries(root) {
    const positions = [];
    function walk(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        for (const { index, segment } of characters.segment(node.data)) {
          positions.push({ node, offset: index + segment.length, segment });
        }
      } else if (node.matches?.('br, img, hr')) {
        const offset = Array.prototype.indexOf.call(node.parentNode.childNodes, node);
        positions.push({ node: node.parentNode, offset: offset + 1 });
      } else {
        node.childNodes.forEach(walk);
      }
    }
    root.childNodes.forEach(walk);
    return positions;
  }

  function slice(root, point, head) {
    const node = root.cloneNode(false);
    const range = new Range();
    range.selectNodeContents(root);
    if (head) range.setEnd(point.node, point.offset);
    else range.setStart(point.node, point.offset);
    node.append(range.cloneContents());
    if (!head && root.matches('ol')) {
      const first = node.querySelector(':scope > li');
      if (first?.dataset.ordinal) node.start = Number(first.dataset.ordinal);
    }
    return node;
  }

  function largest(count, predicate) {
    let low = 0;
    let high = count + 1;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      if (predicate(mid)) low = mid;
      else high = mid;
    }
    return low;
  }

  function textSplit(root, fits) {
    const points = boundaries(root);
    let count = largest(points.length - 1, n => fits(slice(root, points[n - 1], true)));
    if (count) {
      const isLatinWord = text => Boolean(text && /^[A-Za-z0-9'’-]$/u.test(text));
      let at = count;
      while (at && isLatinWord(points[at - 1]?.segment) && isLatinWord(points[at]?.segment)) at--;
      if (at) count = at;
    }
    if (!count) return null;
    return [slice(root, points[count - 1], true), slice(root, points[count - 1], false)];
  }

  function tablePortion(table, rows) {
    const out = table.cloneNode(false);
    const groups = new Map();
    for (const child of table.children) {
      if (child.matches('colgroup')) out.append(child.cloneNode(true));
    }
    for (const row of rows) {
      const group = row.parentNode;
      if (!groups.has(group)) {
        const copy = group.cloneNode(false);
        groups.set(group, copy);
        out.append(copy);
      }
      groups.get(group).append(row.cloneNode(true));
    }
    return out;
  }

  function rowPortion(row, contents) {
    const out = row.cloneNode(false);
    const group = row.parentNode.cloneNode(false);
    const table = tablePortion(row.closest('table'), []);
    table.append(group);
    group.append(out);
    contents.forEach(cell => out.append(cell.cloneNode(true)));
    return table;
  }

  function splitRow(row, fits) {
    const cells = [...row.cells];
    const empty = cells.map(cell => cell.cloneNode(false));
    const heads = [...empty];
    const tails = [...empty];
    let moved = false;
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i];
      const fitsCell = candidate => {
        const trial = [...heads];
        trial[i] = candidate;
        return fits(rowPortion(row, trial));
      };
      if (fitsCell(cell)) {
        heads[i] = cell;
        moved ||= cell.hasChildNodes();
      } else {
        const parts = textSplit(cell, fitsCell);
        if (parts) {
          [heads[i], tails[i]] = parts;
          moved = true;
        } else {
          tails[i] = cell;
        }
      }
    }
    if (!moved) return null;
    return [rowPortion(row, heads), rowPortion(row, tails)];
  }

  function tableSplit(table, fits) {
    const rows = [...table.rows];
    const count = largest(rows.length - 1, n => fits(tablePortion(table, rows.slice(0, n))));
    if (count) return [tablePortion(table, rows.slice(0, count)), tablePortion(table, rows.slice(count))];
    if (!rows.length) return null;
    const parts = splitRow(rows[0], fits);
    if (!parts) return null;
    const tail = tablePortion(table, [rows[0], ...rows.slice(1)]);
    tail.rows[0].replaceWith(parts[1].rows[0]);
    return [parts[0], tail];
  }

  function prepare(node) {
    node.querySelectorAll('ol').forEach(list => {
      [...list.children].forEach((li, i) => { li.dataset.ordinal = String(list.start + i); });
    });
    node.querySelectorAll('table').forEach(table => {
      if (table.querySelector(':scope > colgroup')) return;
      const count = Math.max(1, ...[...table.rows].map(row =>
        [...row.cells].reduce((sum, cell) => sum + cell.colSpan, 0)));
      const group = document.createElement('colgroup');
      for (let i = 0; i < count; i++) group.append(document.createElement('col'));
      table.prepend(group);
    });
    return node;
  }

  function splitBlock(block, fits) {
    const content = block.querySelector(':scope > .flow-content');
    if (!content || content.querySelector('img')) return null;
    const children = [...content.children];
    const combine = (nodes, tail) => {
      const result = block.cloneNode(false);
      const body = content.cloneNode(false);
      body.append(...nodes.map(node => node.cloneNode(true)));
      result.append(body);
      if (tail) {
        result.removeAttribute('data-first');
        result.style.marginTop = '0px';
      }
      return result;
    };
    const whole = largest(children.length, n => fits(combine(children.slice(0, n), false)));
    if (whole === children.length) return null;
    const child = children[whole];
    const prefix = children.slice(0, whole);
    const remainder = children.slice(whole + 1);
    const test = fragment => fits(combine([...prefix, fragment], false));
    const pair = child.matches('table') ? tableSplit(child, test) : textSplit(child, test);
    if (pair) return [combine([...prefix, pair[0]], false), combine([pair[1], ...remainder], true)];
    if (whole) return [combine(prefix, false), combine(children.slice(whole), true)];
    return null;
  }

  function splitCallout(box, fits) {
    const children = [...box.children];
    const wrap = (nodes, tail = false) => {
      const copy = box.cloneNode(false);
      copy.append(...nodes.map(node => node.cloneNode(true)));
      if (tail) copy.removeAttribute('data-source-page-start');
      if (copy.firstElementChild) copy.firstElementChild.style.marginTop = '0px';
      return copy;
    };
    const whole = largest(children.length, n => fits(wrap(children.slice(0, n))));
    if (whole === children.length) return null;
    const left = children.slice(0, whole);
    const rest = children.slice(whole + 1);
    const next = children[whole];
    const halves = splitBlock(next, part => fits(wrap([...left, part])));
    if (halves) {
      for (const piece of halves) piece.dataset.split = '';
      return [wrap([...left, halves[0]]), wrap([halves[1], ...rest], true)];
    }
    return whole ? [wrap(left), wrap(children.slice(whole), true)] : null;
  }

  function paginate(host, blocks, createPage) {
    const pages = [];
    host.replaceChildren();
    function open() {
      const page = createPage();
      host.append(page.sheet);
      pages.push(page);
      return page;
    }
    let page = open();
    function fits(candidate) {
      page.body.append(candidate);
      const end = candidate.getBoundingClientRect().bottom;
      const ok = end <= page.body.getBoundingClientRect().bottom - 0.2 + epsilon;
      candidate.remove();
      return ok;
    }
    for (const source of blocks) {
      if (source.hasAttribute('data-source-page-start') && page.body.childElementCount) page = open();
      let block = prepare(source);
      while (true) {
        if (fits(block)) {
          page.body.append(block);
          break;
        }
        const callout = block.matches('.flow-callout');
        const pieces = callout ? (page.body.childElementCount ? null : splitCallout(block, fits)) : splitBlock(block, fits);
        if (pieces) {
          for (const piece of pieces) piece.dataset.split = '';
          page.body.append(pieces[0]);
          block = pieces[1];
          page = open();
        } else if (page.body.childElementCount) {
          page = open();
        } else {
          // An indivisible object can extend its own page. The body is never clipped.
          page.sheet.classList.add('flow-oversize');
          page.body.append(block);
          break;
        }
      }
    }
    pages.forEach(({number}, i) => { number.textContent = host.lang === 'zh' ?
      '第 ' + (i + 1) + ' / ' + pages.length + ' 页' : 'Page ' + (i + 1) + ' / ' + pages.length; });
    return pages;
  }

  return { paginate };
})();
