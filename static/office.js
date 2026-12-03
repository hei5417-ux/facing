/* Word, PDF, and Markdown for the extension. The page layout stays in the existing scripts. */
const FacingOffice = (() => {
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const textDecoder = new TextDecoder('utf-8');

  function fail(message) {
    const error = new Error(message);
    error.status = 400;
    throw error;
  }

  function kids(el) {
    if (!el) return [];
    if (el.children) return [...el.children];
    return [...el.childNodes].filter(node => node.nodeType === 1);
  }

  function named(el, name) {
    return kids(el).filter(node => node.localName === name);
  }

  function attr(el, name) {
    if (!el) return '';
    return el.getAttributeNS?.(W, name) || el.getAttribute('w:' + name) || el.getAttribute(name) || '';
  }

  function detectLang(text) {
    const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    const latin = (text.match(/[A-Za-z]{2,}/g) || []).length;
    return cjk > latin * 1.2 && cjk >= 4 ? 'zh' : 'en';
  }

  function newId() {
    const bytes = new Uint8Array(6);
    crypto.getRandomValues(bytes);
    return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
  }

  function makeBlock(md, lang, style, extra) {
    const other = lang === 'en' ? 'zh' : 'en';
    const block = {
      id: newId(),
      [lang]: md,
      [other]: '',
      ['origin_' + lang]: md,
      ['origin_' + other]: '',
      ['base_' + lang]: md,
      ['base_' + other]: '',
      ['accepted_' + lang]: md,
      ['accepted_' + other]: '',
      style: style || { size: 11, bold: false, gap: 7, lineHeight: 1.55 },
      box: '',
      y: 0,
    };
    if (extra) Object.assign(block, extra);
    return block;
  }

  function projectShell(name, lang, page, warnings) {
    return {
      version: 1,
      srcLang: lang,
      tgtLang: lang === 'en' ? 'zh' : 'en',
      name,
      warnings: warnings || [],
      pages: [page],
    };
  }

  const CRC = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (const b of bytes) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  function concat(parts) {
    const size = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }

  function u16(n) { return Uint8Array.of(n & 255, (n >> 8) & 255); }
  function u32(n) { return Uint8Array.of(n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255); }

  function zipStore(files) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const [name, data] of Object.entries(files)) {
      const nameBytes = new TextEncoder().encode(name);
      const crc = crc32(data);
      const local = concat([
        u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(0), u16(0),
        u32(crc), u32(data.length), u32(data.length), u16(nameBytes.length), u16(0),
        nameBytes, data,
      ]);
      locals.push(local);
      centrals.push(concat([
        u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(0), u16(0),
        u32(crc), u32(data.length), u32(data.length), u16(nameBytes.length), u16(0), u16(0),
        u16(0), u16(0), u32(0), u32(offset), nameBytes,
      ]));
      offset += local.length;
    }
    const central = concat(centrals);
    const end = concat([
      u32(0x06054b50), u16(0), u16(0), u16(centrals.length), u16(centrals.length),
      u32(central.length), u32(offset), u16(0),
    ]);
    return concat([...locals, central, end]);
  }

  async function inflateRaw(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function unzip(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocd = -1;
    const start = Math.max(0, bytes.length - 22 - 65536);
    for (let i = bytes.length - 22; i >= start; i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) fail('无法读取该 Word 文件，请确认它是有效的 .docx 文档。');
    const count = view.getUint16(eocd + 10, true);
    let pos = view.getUint32(eocd + 16, true);
    const files = {};
    for (let n = 0; n < count; n++) {
      if (pos + 46 > bytes.length || view.getUint32(pos, true) !== 0x02014b50) break;
      const method = view.getUint16(pos + 10, true);
      const compSize = view.getUint32(pos + 20, true);
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const commentLen = view.getUint16(pos + 32, true);
      const localOff = view.getUint32(pos + 42, true);
      const name = textDecoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
      const localNameLen = view.getUint16(localOff + 26, true);
      const localExtraLen = view.getUint16(localOff + 28, true);
      const dataStart = localOff + 30 + localNameLen + localExtraLen;
      const comp = bytes.subarray(dataStart, dataStart + compSize);
      if (method === 0) files[name] = comp;
      else if (method === 8) files[name] = await inflateRaw(comp);
      else fail('这份 Word 使用了插件无法解开的压缩方式。');
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return files;
  }

  function xmlText(bytes) {
    return bytes ? textDecoder.decode(bytes).replace(/^\uFEFF/, '') : '';
  }

  function parseXml(text) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) fail('无法读取该 Word 文件，请确认它是有效的 .docx 文档。');
    return doc;
  }

  const child = (node, name) => named(node, name)[0];

  function styleReader(xml) {
    const root = xml && parseXml(xml).documentElement;
    const styles = new Map(named(root, 'style').map(style => [attr(style, 'styleId'), style]));
    const defaults = child(child(child(root, 'docDefaults'), 'rPrDefault'), 'rPr');
    const defaultTable = [...styles.values()].find(style =>
      attr(style, 'type') === 'table' && ['1', 'true'].includes(attr(style, 'default')));
    function chain(id) {
      const result = new Set();
      let style = styles.get(id);
      while (style && !result.has(style)) {
        result.add(style);
        style = styles.get(attr(child(style, 'basedOn'), 'val'));
      }
      return [...result];
    }
    return { chain, defaults, defaultTable };
  }

  function readBorders(node) {
    const result = {};
    for (const edge of kids(node)) {
      const type = attr(edge, 'val').toLowerCase();
      const side = { start: 'left', end: 'right' }[edge.localName] || edge.localName;
      if (!['top', 'right', 'bottom', 'left', 'insideH', 'insideV'].includes(side)) continue;
      const color = attr(edge, 'color');
      result[side] = ['nil', 'none'].includes(type) || attr(edge, 'sz') === '0' ? false : {
        color: /^[0-9a-f]{6}$/i.test(color) ? '#' + color : '',
        size: Number(attr(edge, 'sz')) || 4,
        type: ['double', 'dashed', 'dotted'].includes(type) ? type : 'single',
      };
    }
    return result;
  }

  function paragraphPieces(p, highlights) {
    const pieces = [];
    const visit = node => {
      for (const child of kids(node)) {
        if (child.localName === 'r') {
          const text = kids(child).map(node => {
            if (node.localName === 't') return node.textContent;
            if (node.localName === 'tab') return '\t';
            if (node.localName === 'br' || node.localName === 'cr') return '\n';
            if (node.localName !== 'sym') return '';
            const code = attr(node, 'char').toUpperCase().replace(/^F0/, '00');
            if (/^wingdings$/i.test(attr(node, 'font'))) {
              return { '00FE': '☑', '00A8': '☐', '00FC': '✓', '00FD': '☒' }[code] || '';
            }
            const value = parseInt(code, 16);
            return value > 0 && value < 0xE000 ? String.fromCodePoint(value) : '';
          }).join('');
          if (!text) continue;
          const rpr = named(child, 'rPr')[0];
          const marker = attr(named(rpr, 'highlight')[0], 'val');
          if (highlights && marker && marker !== 'none' && text.trim()) highlights.push({ text: text.trim(), color: marker });
          const on = tag => {
            const node = rpr && kids(rpr).find(n => n.localName === tag);
            return Boolean(node) && attr(node, 'val') !== '0' && attr(node, 'val') !== 'false';
          };
          let piece = text;
          if (on('b') && on('i')) piece = '***' + text + '***';
          else if (on('b')) piece = '**' + text + '**';
          else if (on('i')) piece = '*' + text + '*';
          pieces.push(piece);
        } else if (['hyperlink', 'sdt', 'sdtContent', 'ins', 'smartTag'].includes(child.localName)) {
          visit(child);
        }
      }
    };
    visit(p);
    return pieces.join('');
  }

  function paragraphStyle(p, styles) {
    const ppr = child(p, 'pPr');
    const id = attr(child(ppr, 'pStyle'), 'val');
    const chain = styles.chain(id);
    const name = attr(child(chain[0], 'name'), 'val') || id;
    const type = name.match(/heading\s*([1-3])|标题\s*([1-3])/i);
    const heading = type ? Number(type[1] || type[2]) : /^(title|标题)$/i.test(name) ? 1 : 0;
    const direct = named(p, 'r').find(run => named(run, 't').some(text => text.textContent.trim()));
    const runProperties = [child(direct, 'rPr'), child(ppr, 'rPr'),
      ...chain.map(style => child(style, 'rPr')), styles.defaults];
    const runValue = (tag, key) => runProperties.map(run => attr(child(run, tag), key)).find(Boolean);
    const isOn = tag => {
      const node = runProperties.slice(1).map(run => child(run, tag)).find(Boolean);
      return !!node && !['0', 'false', 'off'].includes(attr(node, 'val'));
    };
    const properties = [ppr, ...chain.map(style => child(style, 'pPr'))];
    const borders = Object.assign({}, ...properties.slice().reverse().map(pr => readBorders(child(pr, 'pBdr'))));
    const gap = properties.map(pr => attr(child(pr, 'spacing'), 'before')).find(Boolean);
    return { heading, numbered: Number(attr(child(child(ppr, 'numPr'), 'numId'), 'val')) > 0,
      size: Number(runValue('sz', 'val')) / 2 || 11, font: runValue('rFonts', 'ascii'),
      bold: isOn('b'), gap: gap === undefined ? 7 : Number(gap) / 20, borders };
  }

  function readParagraph(p, styles) {
    const { heading, numbered, ...style } = paragraphStyle(p, styles);
    let text = paragraphPieces(p).trimEnd();
    if (numbered && text && !/^([-*+]|\d+[.)])\s/.test(text)) text = '- ' + text;
    if (heading && text) text = '#'.repeat(heading) + ' ' + text.replace(/^#{1,6}\s+/, '');
    return { text, style: { ...style, lineHeight: 1.26 } };
  }

  function readTable(tbl, styles, pageWidth) {
    const props = child(tbl, 'tblPr');
    const styleId = attr(child(props, 'tblStyle'), 'val') || attr(styles.defaultTable, 'styleId');
    const tableBorders = Object.assign({}, ...styles.chain(styleId).reverse()
      .map(style => readBorders(child(child(style, 'tblPr'), 'tblBorders'))),
    readBorders(child(props, 'tblBorders')));
    const widths = named(child(tbl, 'tblGrid'), 'gridCol').map(col => Number(attr(col, 'w')) || 0);
    const physical = widths.reduce((total, width) => total + width, 0);
    const preferred = child(props, 'tblW');
    const measure = Number(attr(preferred, 'w'));
    const unit = attr(preferred, 'type');
    const width = unit === 'pct' && measure > 0 ? measure / 5000
      : (unit === 'dxa' && measure > 0 ? measure : physical) / (20 * Math.max(1, pageWidth)) || 1;
    const sourceRows = named(tbl, 'tr');
    const columns = Math.max(widths.length, ...sourceRows.map(row => named(row, 'tc').reduce((sum, tc) =>
      sum + (Number(attr(child(child(tc, 'tcPr'), 'gridSpan'), 'val')) || 1), 0)));
    const cols = widths.length === columns && physical > 0 ? widths.map(value => value / physical) : [];
    const rows = sourceRows.map((row, r) => {
      let column = 0;
      return named(row, 'tc').map(tc => {
        const pr = child(tc, 'tcPr');
        const span = Math.max(1, Number(attr(child(pr, 'gridSpan'), 'val')) || 1);
        const border = readBorders(child(pr, 'tcBorders'));
        const highlights = [];
        const paragraphs = named(tc, 'p');
        const text = paragraphs.map(p => paragraphPieces(p, highlights).trim()).join('\n').trimEnd();
        const typography = paragraphs.length ? paragraphStyle(paragraphs[0], styles) : {};
        const edges = {};
        for (const [side, outer, inside] of [
          ['top', r === 0, 'insideH'], ['right', column + span >= columns, 'insideV'],
          ['bottom', r === sourceRows.length - 1, 'insideH'], ['left', column === 0, 'insideV'],
        ]) {
          const value = border[side] ?? tableBorders[outer ? side : inside];
          if (value) edges[side] = value;
        }
        column += span;
        const underscores = text.match(/^(.*?)\s*_{3,}\s*$/u);
        const tabRule = paragraphs.length === 1 && paragraphPieces(paragraphs[0]).endsWith('	') &&
          named(child(child(paragraphs[0], 'pPr'), 'tabs'), 'tab').some(tab => attr(tab, 'leader') === 'underscore');
        const font = typography.font;
        const size = typography.size;
        return { span, text: underscores ? underscores[1] : text, borders: edges, rule: !!underscores || tabRule,
          line: !text && !!edges.bottom && !edges.top && !edges.left && !edges.right,
          highlights, font, size };
      });
    }).filter(row => row.length);
    const columnsOnly = !rows.some(row => row.some(cell => !cell.line && Object.keys(cell.borders).length));
    return { rows, cols, width, word: true, columnsOnly };
  }

  function bindGrid(grid, lang) {
    const other = lang === 'en' ? 'zh' : 'en';
    return { ...grid, rows: grid.rows.map(row => row.map(({ text, ...format }) => ({
      ...format, [lang]: text, [other]: '', ['base_' + lang]: text, ['base_' + other]: '',
    }))) };
  }

  function rowsToMarkdown(rows) {
    if (!rows.length) return '';
    const width = Math.max(...rows.map(row => row.reduce((sum, cell) => sum + cell.span, 0)));
    const line = row => {
      const cells = [];
      row.forEach(cell => {
        cells.push(String(cell.text || '').replace(/\|/g, '\\|').replace(/\n/g, ' '));
        for (let i = 1; i < cell.span; i++) cells.push('');
      });
      while (cells.length < width) cells.push('');
      return '| ' + cells.slice(0, width).join(' | ') + ' |';
    };
    return [line(rows[0]), '| ' + Array(width).fill('---').join(' | ') + ' |', ...rows.slice(1).map(line)].join('\n');
  }

  function relTargets(xml) {
    if (!xml) return [];
    const doc = parseXml(xml);
    return [...doc.getElementsByTagName('*')].filter(n => n.localName === 'Relationship').map(rel => {
      let target = rel.getAttribute('Target') || '';
      if (target && !target.startsWith('word/') && !target.startsWith('/')) target = 'word/' + target.replace(/^\.\//, '');
      return { id: rel.getAttribute('Id') || '', type: rel.getAttribute('Type') || '', target: target.replace(/^\//, '') };
    });
  }

  function partText(files, target) {
    const xml = xmlText(files[target]);
    if (!xml) return '';
    const doc = parseXml(xml);
    return [...doc.getElementsByTagName('*')].filter(n => n.localName === 'p' && n.parentNode?.localName !== 'tc')
      .map(p => paragraphPieces(p).trim()).filter(Boolean).join('\n');
  }

  function pageSetup(body) {
    const sect = [...body.getElementsByTagName('*')].find(n => n.localName === 'sectPr');
    const pgSz = sect && [...sect.getElementsByTagName('*')].find(n => n.localName === 'pgSz');
    const pgMar = sect && [...sect.getElementsByTagName('*')].find(n => n.localName === 'pgMar');
    const pt = (node, name, fallback) => {
      const value = Number(attr(node, name));
      return value > 0 ? Math.round(value / 20) : fallback;
    };
    return {
      width: pt(pgSz, 'w', 612),
      height: pt(pgSz, 'h', 792),
      top: pt(pgMar, 'top', 72),
      right: pt(pgMar, 'right', 72),
      left: pt(pgMar, 'left', 72),
    };
  }

  async function importDocx(bytes, name) {
    const files = await unzip(bytes);
    const documentXml = xmlText(files['word/document.xml']);
    if (!documentXml) fail('该 .docx 文件缺少正文内容（word/document.xml）。');
    const doc = parseXml(documentXml);
    const body = [...doc.getElementsByTagName('*')].find(n => n.localName === 'body');
    if (!body) fail('Word 文档中未提取到可编辑的文字或表格内容。');
    const setup = pageSetup(body);
    const styles = styleReader(xmlText(files['word/styles.xml']));
    const samples = [];
    const raw = [];
    for (const child of kids(body)) {
      if (child.localName === 'p') {
        const item = readParagraph(child, styles);
        if (!item.text) continue;
        samples.push(item.text);
        raw.push({ kind: 'text', ...item });
      } else if (child.localName === 'tbl') {
        const grid = readTable(child, styles, setup.width - setup.left - setup.right);
        if (!grid.rows.length) continue;
        grid.rows.forEach(row => row.forEach(cell => samples.push(cell.text)));
        raw.push({ kind: 'table', grid, text: rowsToMarkdown(grid.rows), style: { size: 11, gap: 8, lineHeight: 1.28 } });
      }
    }
    if (!raw.length) fail('Word 文档中未提取到可编辑的文字或表格内容。');
    const lang = detectLang(samples.join('\n'));
    const blocks = raw.map(item => {
      const block = makeBlock(item.text, lang, item.style);
      if (item.kind === 'table') block.grid = bindGrid(item.grid, lang);
      return block;
    });
    const rels = relTargets(xmlText(files['word/_rels/document.xml.rels']));
    const header = rels.filter(rel => rel.type.includes('/header')).map(rel => partText(files, rel.target)).filter(Boolean).join('\n');
    const footer = rels.filter(rel => rel.type.includes('/footer')).map(rel => partText(files, rel.target)).filter(Boolean).join('\n');
    const page = { ...setup, boxes: [], blocks };
    if (header) page.headerBlock = makeBlock(header, lang, { size: 8.5, gap: 4, lineHeight: 1.3 });
    if (footer) page.footerBlock = makeBlock(footer, lang, { size: 8.5, gap: 4, lineHeight: 1.3 });
    return projectShell(name, lang, page, []);
  }

  function markdownChunks(text) {
    const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
    const chunks = [];
    let buf = [];
    const flush = () => {
      const value = buf.join('\n').trim();
      buf = [];
      if (value) chunks.push(value);
    };
    for (const line of lines) {
      if (!line.trim()) { flush(); continue; }
      if (/^#{1,6}\s/.test(line)) { flush(); chunks.push(line.trim()); continue; }
      buf.push(line);
    }
    flush();
    return chunks;
  }

  function importText(text, name) {
    const chunks = markdownChunks(text);
    if (!chunks.length) fail('文件内容为空。');
    const lang = detectLang(chunks.join('\n'));
    const blocks = chunks.map(chunk => makeBlock(chunk, lang, {
      size: chunk.startsWith('# ') ? 20 : chunk.startsWith('## ') ? 14.5 : chunk.startsWith('### ') ? 12 : 11,
      bold: chunk.startsWith('#'),
      gap: chunk.startsWith('#') ? 10 : 7,
      lineHeight: 1.55,
    }));
    return projectShell(name, lang, {
      width: 595, height: 842, left: 54, right: 54, top: 50, boxes: [], blocks,
    }, []);
  }

  function pdfLines(content, view, paint) {
    const rows = [];
    for (const item of content.items) {
      if (!item.str) continue;
      const transform = FacingPdfLayout.multiply(view.transform, item.transform);
      const [x, baseline] = transform.slice(4);
      const size = Math.hypot(transform[2], transform[3]) || item.height || 11;
      const width = item.width * view.scale || item.str.length * size * .45;
      const style = content.styles[item.fontName] || {};
      const ascent = Number.isFinite(style.ascent) ? style.ascent : .82;
      const descent = Number.isFinite(style.descent) ? style.descent : -.24;
      const x1 = x + (transform[0] < 0 ? -width : width);
      const part = {
        x: Math.min(x, x1), x1: Math.max(x, x1), baseline, size, text: item.str, font: item.fontName,
        y: baseline - size * ascent, y1: baseline - size * descent,
        color: paint.textColor(item.fontName, Math.min(x, x1), baseline, size),
      };
      rows.push(part);
    }
    rows.sort((a, b) => a.baseline - b.baseline);
    const baselines = [];
    for (const part of rows) {
      const previous = baselines.at(-1);
      if (previous && Math.abs(previous.baseline - part.baseline) <= Math.max(1, part.size * .18)) {
        previous.parts.push(part);
      } else {
        baselines.push({ baseline: part.baseline, parts: [part] });
      }
    }
    const lines = [];
    for (const row of baselines) {
      let parts = [], end = 0;
      function flush() {
        const words = parts.filter(part => part.text.trim());
        if (!words.length) return;
        const main = words.reduce((a, b) => a.text.length >= b.text.length ? a : b);
        lines.push({
          parts, baseline: row.baseline, size: Math.round(main.size * 10) / 10, color: main.color,
          x: Math.min(...words.map(part => part.x)), x1: Math.max(...words.map(part => part.x1)),
          y: Math.min(...words.map(part => part.y)), y1: Math.max(...words.map(part => part.y1)),
          raw: parts.map(part => part.text).join('').replace(/\s+/gu, ' ').trim(),
        });
      }
      for (const part of row.parts.sort((a, b) => a.x - b.x)) {
        const gap = part.x - end, prior = parts.at(-1);
        if (prior && gap > Math.max(24, 2.7 * part.size)) {
          flush();
          parts = [];
        } else if (prior && gap > 1.2 && !/\s$/u.test(prior.text) && !/^\s/u.test(part.text)) {
          parts.push({ ...prior, text: ' ' });
        }
        parts.push(part);
        end = parts.length === 1 ? part.x1 : Math.max(end, part.x1);
      }
      flush();
    }
    return lines.sort((a, b) => a.baseline - b.baseline || a.x - b.x);
  }

  function markdownRuns(parts, baseBold, baseItalic) {
    let out = '';
    let index = 0;
    while (index < parts.length) {
      const bold = parts[index].bold && !baseBold;
      const italic = parts[index].italic && !baseItalic;
      let text = '';
      while (index < parts.length && (parts[index].bold && !baseBold) === bold &&
          (parts[index].italic && !baseItalic) === italic) {
        text += parts[index].text;
        index++;
      }
      const core = text.trim();
      if (!core) { out += text; continue; }
      const lead = text.match(/^\s*/u)[0];
      const tail = text.match(/\s*$/u)[0];
      const marker = (bold ? '**' : '') + (italic ? '*' : '');
      out += lead + marker + core + marker + (index < parts.length ? tail : '');
    }
    return out;
  }

  async function importPdf(bytes, name) {
    if (!globalThis.pdfjsLib) fail('PDF 组件没有载入。');
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'static/pdf.worker.min.js';
    let pdf;
    try {
      pdf = await pdfjsLib.getDocument({ data: bytes.slice(), isEvalSupported: false, useWorkerFetch: false, disableFontFace: true }).promise;
    } catch (error) {
      const message = String(error && error.message || '');
      if (/password/i.test(message)) fail('暂不支持加密 PDF，请先解除密码后再导入。');
      fail('无法读取该 PDF。');
    }
    if (pdf.numPages > 120) fail('单份文档最多支持 120 页。');
    const pages = [];
    const samples = [];
    let count = 0;
    const clause = /^\s*(?:\d+(?:\.\d+){0,3}[\.)、\s]|第[零一二三四五六七八九十百千万0-9]+[条章节])/i;
    const pageLabel = /^(?:Page\s*\d+(?:\s*(?:of|\/|-)\s*\d+)?|\d+\s*(?:of|\/)\s*\d+|第\s*\d+\s*页)$/i;
    for (let pageNo = 1; pageNo <= pdf.numPages; pageNo++) {
      const page = await pdf.getPage(pageNo);
      const view = page.getViewport({ scale: 1 });
      const [content, operators] = await Promise.all([page.getTextContent(), page.getOperatorList()]);
      const paint = FacingPdfLayout.readPaint(view, operators, pdfjsLib.OPS);
      const styles = content.styles || {};
      const lines = pdfLines(content, view, paint);
      const bodyLines = [];
      const footLines = [];
      for (const line of lines) {
        const low = line.y > view.height * 0.9 && line.size <= 10.5;
        (low || (pageLabel.test(line.raw) && line.y > view.height * 0.8) ? footLines : bodyLines).push(line);
      }
      const fontName = {};
      for (const key of Object.keys(styles)) {
        const font = await new Promise(resolve => page.commonObjs.get(key, resolve));
        fontName[key] = String(font && (font.name || font.loadedName) || '');
      }
      const fontBold = font => /bold|semibold|demibold|heavy|black/i.test(fontName[font] || '');
      const fontItalic = font => /italic|oblique/i.test(fontName[font] || '');
      for (const line of lines) {
        line.parts.forEach(part => {
          part.bold = fontBold(part.font);
          part.italic = fontItalic(part.font);
        });
        for (let i = 1; i < line.parts.length - 1; i++) {
          if (!line.parts[i].text.trim() && line.parts[i - 1].bold && line.parts[i + 1].bold) line.parts[i].bold = true;
        }
        const words = line.parts.filter(part => part.text.trim());
        line.bold = Boolean(words.length) && words.every(part => part.bold);
        line.italic = Boolean(words.length) && words.every(part => part.italic);
      }
      const boxes = FacingPdfLayout.boxesFor(paint, bodyLines, view, newId);
      for (const line of bodyLines) {
        const box = boxes.find(item => FacingPdfLayout.contains(item, line));
        line.box = box ? box.id : '';
      }
      const tally = new Map();
      bodyLines.filter(line => !line.bold).forEach(line => tally.set(line.size, (tally.get(line.size) || 0) + 1));
      let body = 11;
      let best = 0;
      tally.forEach((n, size) => { if (n > best) { best = n; body = size; } });
      const margin = bodyLines.length ? Math.max(12, Math.min(...bodyLines.map(line => line.x), view.width * 0.085)) : 54;
      const groups = [];
      for (const line of bodyLines) {
        const prev = groups.length ? groups[groups.length - 1].at(-1) : null;
        const same = prev && !clause.test(line.raw) && line.box === prev.box && Math.abs(line.size - prev.size) < .35
          && line.bold === prev.bold && line.italic === prev.italic && line.color === prev.color &&
          Math.abs(line.x - prev.x) < 14 && line.baseline > prev.baseline &&
          line.baseline - prev.baseline <= line.size * 1.72;
        if (same) groups[groups.length - 1].push(line);
        else groups.push([line]);
      }
      const blocks = [];
      let prevBottom = null, prevBox = '';
      for (const group of groups) {
        const first = group[0];
        const level = first.size >= body * 1.55 && first.bold ? 1
          : first.size >= body * 1.13 && first.bold ? 2
          : first.bold && group.length === 1 && first.raw.length < 90 && clause.test(first.raw) ? 3 : 0;
        const runs = [];
        for (const line of group) {
          const last = runs.at(-1), next = line.parts[0];
          if (last && next && !/\s$/u.test(last.text) && !/^\s/u.test(next.text) &&
              !(/[\p{Script=Han}，。！？；：、]$/u.test(last.text) && /^[\p{Script=Han}，。！？；：、]/u.test(next.text))) {
            runs.push({ text: ' ', bold: last.bold && next.bold, italic: last.italic && next.italic });
          }
          runs.push(...line.parts);
        }
        let text = markdownRuns(runs, first.bold, first.italic).trim();
        if (!text) continue;
        if (!level && /^\d{1,3}\.\s/.test(text)) text = text.replace(/^(\d{1,3})\.(\s)/, '$1\\.$2');
        const prefix = level ? '#'.repeat(level) + ' ' : '';
        const box = boxes.find(item => item.id === first.box);
        const gap = prevBottom == null ? 0 : Math.max(0, Math.min(25, first.y - prevBottom - (first.box === prevBox ? 3 : 12)));
        const spacing = group.length > 1 ? (group[1].baseline - first.baseline) / first.size : 1.48;
        blocks.push(makeBlock(prefix + text, 'en', {
          size: first.size,
          bold: first.bold,
          italic: Boolean(first.italic),
          color: first.color,
          lineHeight: Math.max(1.25, Math.min(2, spacing)),
          gap: Math.round(gap * 10) / 10,
          indent: Math.max(0, first.x - (box ? box.edge + box.borderWidth + box.padding : margin)),
        }, { box: first.box || '', y: first.y, pdfPage: pageNo }));
        prevBottom = group[group.length - 1].y1;
        prevBox = first.box;
        count += 1;
        samples.push(text);
      }
      const footer = footLines.map(line => line.raw.replace(/\s+(?:Page\s*\d+(?:\s*(?:of|\/|-)\s*\d+)?|第\s*\d+\s*页)\s*$/i, '').trim())
        .filter(text => text && !pageLabel.test(text)).join(' ').trim();
      const left = Math.round(margin);
      const rightEdge = Math.max(view.width - margin, ...bodyLines.map(line => line.x1), ...boxes.map(box => box.x + box.w));
      const tops = bodyLines.map(line => line.y).concat(boxes.map(box => box.y - 8));
      const pageObj = {
        width: Math.round(view.width),
        height: Math.round(view.height),
        left,
        right: Math.max(12, Math.round(view.width - rightEdge)),
        top: Math.round(tops.length ? Math.min(...tops) : view.height * 0.065),
        boxes: boxes.map(({ id, background, border, padding, borderWidth, outline, pdfPadding, edge, x, w }) => ({
          id, background, border, padding, borderWidth, outline, pdfPadding,
          pdfInset: [Math.max(0, edge - margin), Math.max(0, rightEdge - x - w)],
        })),
        blocks,
      };
      if (footer) pageObj.footerBlock = makeBlock(footer, 'en', { size: 8.5, gap: 4, lineHeight: 1.3 });
      pages.push(pageObj);
    }
    if (!count) fail('这份 PDF 没有可复制的文字。扫描件请先另存为 Word，或继续用桌面版打开。');
    const lang = detectLang(samples.join('\n'));
    if (lang === 'zh') {
      for (const page of pages) {
        for (const block of page.blocks) {
          block.zh = block.en; block.en = '';
          block.base_zh = block.base_en; block.base_en = '';
          block.origin_zh = block.origin_en; block.origin_en = '';
          block.accepted_zh = block.accepted_en; block.accepted_en = '';
        }
        if (page.footerBlock) {
          page.footerBlock.zh = page.footerBlock.en;
          page.footerBlock.en = '';
          page.footerBlock.base_zh = page.footerBlock.base_en;
          page.footerBlock.base_en = '';
        }
      }
    }
    return { version: 1, srcLang: lang, tgtLang: lang === 'zh' ? 'en' : 'zh', name, warnings: [], pages };
  }

  async function importFile(file) {
    const name = file.name || 'Document';
    if (file.size > 30 * 1024 * 1024) fail('文件超过 30 MB。');
    if (/\.(md|markdown|txt)$/i.test(name)) return importText(await file.text(), name);
    if (/\.doc$/i.test(name) && !/\.docx$/i.test(name)) fail('旧版 .doc 无法在浏览器里转换。请在 Word 中另存为 .docx 后再导入。');
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (/\.pdf$/i.test(name) || (bytes[0] === 0x25 && bytes[1] === 0x50)) return importPdf(bytes, name);
    if (/\.docx$/i.test(name) || (bytes[0] === 0x50 && bytes[1] === 0x4b)) return importDocx(bytes, name);
    fail('请导入 PDF、Word、Markdown、文本，或 Facing 项目。');
  }

  function xmlEscape(value) {
    return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function visibleText(text) {
    return String(text || '')
      .replace(/^#{1,6}\s+/, '')
      .replace(/\*\*\*(.+?)\*\*\*/g, '$1')
      .replace(/\*\*(.+?)\*\*/g, '$1')
      .replace(/\*(.+?)\*/g, '$1')
      .replace(/~~(.+?)~~/g, '$1')
      .replace(/`([^`]+)`/g, '$1');
  }

  function runXml(text, kind, heading) {
    const props = [
      heading ? '<w:b/>' : '',
      kind === 'del' ? '<w:strike/>' : '',
      kind === 'ins' ? '<w:color w:val="1F7A4D"/><w:u w:val="single"/>' : '',
    ].join('');
    return `<w:r>${props ? '<w:rPr>' + props + '</w:rPr>' : ''}<w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r>`;
  }

  function tokenDiff(a, b) {
    const at = String(a).match(/\s+|\S+/g) || [];
    const bt = String(b).match(/\s+|\S+/g) || [];
    if (!at.length && !bt.length) return [];
    if (at.length * bt.length > 250000) return [{ t: 'del', s: a }, { t: 'ins', s: b }];
    const dp = Array.from({ length: at.length + 1 }, () => new Uint32Array(bt.length + 1));
    for (let i = at.length - 1; i >= 0; i--) {
      for (let j = bt.length - 1; j >= 0; j--) {
        dp[i][j] = at[i] === bt[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const out = [];
    const push = (t, s) => {
      if (!s) return;
      const last = out[out.length - 1];
      if (last && last.t === t) last.s += s;
      else out.push({ t, s });
    };
    let i = 0;
    let j = 0;
    while (i < at.length && j < bt.length) {
      if (at[i] === bt[j]) { push('eq', at[i]); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) push('del', at[i++]);
      else push('ins', bt[j++]);
    }
    while (i < at.length) push('del', at[i++]);
    while (j < bt.length) push('ins', bt[j++]);
    return out;
  }

  function paragraphXml(original, current, redline) {
    const now = visibleText(current);
    const was = visibleText(original);
    if (!now && !(redline && was)) return '';
    const heading = /^#{1,6}\s/.test(String(current || original || ''));
    const collapsed = value => value.replace(/[ \t]{2,}/g, ' ');
    let runs;
    if (!redline || collapsed(was) === collapsed(now)) runs = runXml(now, 'eq', heading);
    else runs = tokenDiff(was, now).map(part => runXml(part.s, part.t, heading)).join('');
    return `<w:p>${runs}</w:p>`;
  }

  function blockParagraphs(original, current, redline) {
    const left = String(original || '').split('\n');
    const right = String(current || '').split('\n');
    const count = Math.max(left.length, right.length);
    const paras = [];
    for (let i = 0; i < count; i++) paras.push(paragraphXml(left[i] || '', right[i] || '', redline));
    return paras.join('');
  }

  function wordTableXml(grid, lang, redline, paperWidth) {
    const width = Math.round(Math.max(0.1, Math.min(1, Number(grid.width) || 1)) * paperWidth);
    const columns = Math.max(1, ...grid.rows.map(row => row.reduce((count, cell) => count + cell.span, 0)));
    const fractions = grid.cols?.length === columns ? grid.cols : Array(columns).fill(1 / columns);
    const sizes = fractions.map(value => Math.max(1, Math.round(Number(value) * width) || 1));
    const geometry = '<w:tblGrid>' + sizes.map(size => '<w:gridCol w:w="' + size + '"/>').join('') + '</w:tblGrid>';
    const edgeTags = ['top', 'left', 'bottom', 'right'];
    const rows = grid.rows.map(row => {
      let column = 0;
      const cells = row.map(cell => {
        const span = Math.max(1, Math.trunc(Number(cell.span)) || 1);
        const size = sizes.slice(column, column + span).reduce((sum, value) => sum + value, 0);
        column += span;
        const borders = edgeTags.map(side => {
          const edge = cell.borders?.[side];
          if (!edge) return '';
          const type = ['dotted', 'dashed', 'double'].includes(edge.type) ? edge.type : 'single';
          const color = /^#[a-f0-9]{6}$/i.test(edge.color || '') ? edge.color.slice(1) : 'auto';
          const size = Math.max(1, Math.min(64, Math.round(Number(edge.size) || 4)));
          return `<w:${side} w:val="${type}" w:sz="${size}" w:color="${color}"/>`;
        }).join('');
        let content = blockParagraphs(cell['base_' + lang], cell[lang], redline) || '<w:p/>';
        if (cell.rule) {
          const tab = `<w:tabs><w:tab w:val="left" w:leader="underscore" w:pos="${Math.max(1, size - 220)}"/></w:tabs>`;
          content = content.replace(/<w:p(?:\/>|>)/, match => '<w:p><w:pPr>' + tab + '</w:pPr>' +
            (match.endsWith('/>') ? '</w:p>' : '')).replace(/<\/w:p>$/, '<w:r><w:tab/></w:r></w:p>');
        }
        return `<w:tc><w:tcPr><w:tcW w:w="${size}" w:type="dxa"/><w:gridSpan w:val="${span}"/>
          ${borders ? '<w:tcBorders>' + borders + '</w:tcBorders>' : ''}</w:tcPr>${content}</w:tc>`;
      }).join('');
      return '<w:tr>' + cells + '</w:tr>';
    }).join('');
    return `<w:tbl><w:tblPr><w:tblW w:w="${width}" w:type="dxa"/><w:tblLayout w:type="fixed"/></w:tblPr>
      ${geometry}${rows}</w:tbl>`;
  }

  function tableXml(grid, lang, redline, paperWidth) {
    if (grid.word) return wordTableXml(grid, lang, redline, paperWidth);
    const rows = (grid.rows || []).map(row => {
      const cells = row.map(cell => {
        const span = Math.max(1, Number(cell.span) || 1);
        const body = blockParagraphs(cell['base_' + lang], cell[lang], redline) || '<w:p/>';
        return `<w:tc><w:tcPr><w:gridSpan w:val="${span}"/></w:tcPr>${body}</w:tc>`;
      }).join('');
      return `<w:tr>${cells}</w:tr>`;
    }).join('');
    return `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>
      <w:top w:val="single" w:sz="4" w:space="0" w:color="D9D3C5"/>
      <w:left w:val="single" w:sz="4" w:space="0" w:color="D9D3C5"/>
      <w:bottom w:val="single" w:sz="4" w:space="0" w:color="D9D3C5"/>
      <w:right w:val="single" w:sz="4" w:space="0" w:color="D9D3C5"/>
      <w:insideH w:val="single" w:sz="4" w:space="0" w:color="D9D3C5"/>
      <w:insideV w:val="single" w:sz="4" w:space="0" w:color="D9D3C5"/>
    </w:tblBorders></w:tblPr>${rows}</w:tbl>`;
  }

  function dataImage(uri) {
    const matched = String(uri || '').match(/^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=]+)$/);
    if (!matched) return null;
    const binary = atob(matched[2]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return { ext: matched[1] === 'png' ? 'png' : 'jpeg', bytes };
  }

  function imageParagraph(relId, widthPt) {
    const cx = Math.round(Math.max(40, widthPt || 200) * 12700);
    const cy = Math.round(cx * 0.66);
    return `<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">
      <wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="1" name="Picture"/>
      <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
        <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
          <pic:nvPicPr><pic:cNvPr id="0" name="Picture"/><pic:cNvPicPr/></pic:nvPicPr>
          <pic:blipFill><a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
          <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
        </pic:pic>
      </a:graphicData></a:graphic>
    </wp:inline></w:drawing></w:r></w:p>`;
  }

  function exportDocx(project, lang, mode) {
    if (!project?.pages?.length) fail('无可导出内容');
    const redline = mode === 'redline';
    const page = project.pages[0];
    const pt = (value, fallback) => {
      const n = Number(value);
      return Number.isFinite(n) ? Math.round(n) : fallback;
    };
    const files = {};
    const rels = [];
    let imageCount = 0;
    const body = [];
    const headerBlock = project.headerBlock || page.headerBlock;
    const footerBlock = project.footerBlock || page.footerBlock;
    const header = String(headerBlock?.[lang] || '').trim();
    const footer = String(footerBlock?.[lang] || '').trim();
    if (header) {
      files['word/header1.xml'] = encodeXml(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${paragraphXml('', header, false)}</w:hdr>`);
      rels.push('<Relationship Id="rIdHeader" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>');
    }
    if (footer) {
      files['word/footer1.xml'] = encodeXml(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
        <w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${paragraphXml('', footer, false)}</w:ftr>`);
      rels.push('<Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>');
    }
    for (const sourcePage of project.pages) {
      for (const block of sourcePage.blocks || []) {
        if (block.image) {
          const image = dataImage(block.image);
          if (!image) continue;
          imageCount += 1;
          const id = 'rIdImg' + imageCount;
          files[`word/media/image${imageCount}.${image.ext}`] = image.bytes;
          rels.push(`<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image${imageCount}.${image.ext}"/>`);
          body.push(imageParagraph(id, block.style?.imageWidth));
          continue;
        }
        if (block.grid) {
          body.push(tableXml(block.grid, lang, redline,
            Math.max(1, pt(page.width, 612) - pt(page.left, 72) - pt(page.right, 72)) * 20));
          continue;
        }
        body.push(blockParagraphs(block['base_' + lang], block[lang], redline));
      }
    }
    const headerRef = header ? '<w:headerReference w:type="default" r:id="rIdHeader"/>' : '';
    const footerRef = footer ? '<w:footerReference w:type="default" r:id="rIdFooter"/>' : '';
    const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
        <w:body>${body.join('')}<w:sectPr>${headerRef}${footerRef}
          <w:pgSz w:w="${pt(page.width, 612) * 20}" w:h="${pt(page.height, 792) * 20}"/>
          <w:pgMar w:top="${pt(page.top, 72) * 20}" w:right="${pt(page.right, 72) * 20}" w:bottom="900" w:left="${pt(page.left, 72) * 20}"/>
        </w:sectPr></w:body>
      </w:document>`;
    files['word/document.xml'] = encodeXml(documentXml);
    files['word/_rels/document.xml.rels'] = encodeXml(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`);
    files['[Content_Types].xml'] = encodeXml(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Default Extension="png" ContentType="image/png"/>
        <Default Extension="jpeg" ContentType="image/jpeg"/>
        <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
        ${header ? '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>' : ''}
        ${footer ? '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>' : ''}
      </Types>`);
    files['_rels/.rels'] = encodeXml(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
      </Relationships>`);
    return zipStore(files);
  }

  function encodeXml(text) {
    return new TextEncoder().encode(text);
  }

  return { importFile, exportDocx, importDocx, importText, importPdf };
})();
window.FacingOffice = FacingOffice;
