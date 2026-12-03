/* Recover editable page decorations from PDF.js painting operations. All bounds are viewport points. */
const FacingPdfLayout = (() => {
  const identity = [1, 0, 0, 1, 0, 0];

  function multiply(current, next) {
    const [A, B, C, D, E, F] = current;
    const [a, b, c, d, e, f] = next;
    return [A*a+C*b, B*a+D*b, A*c+C*d, B*c+D*d, A*e+C*f+E, B*e+D*f+F];
  }

  function point(m, x, y) {
    return [m[0]*x + m[2]*y + m[4], m[1]*x + m[3]*y + m[5]];
  }

  function bounds(matrix, [x0, y0, x1, y1]) {
    const corners = [point(matrix, x0, y0), point(matrix, x1, y0),
      point(matrix, x0, y1), point(matrix, x1, y1)];
    const xs = corners.map(p => p[0]), ys = corners.map(p => p[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }

  function intersect(a, b) {
    return [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
  }

  function union(a, b) {
    if (!a) return b;
    return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
  }

  function color(args) {
    // PDF.js has already converted setFill/StrokeRGBColor operands to byte RGB.
    return '#' + Array.from(args).slice(0, 3).map(n => n.toString(16).padStart(2, '0')).join('');
  }

  function readPaint(view, ops, codes) {
    const names = Object.fromEntries(Object.entries(codes).map(([name, code]) => [code, name]));
    const stack = [];
    let state = { matrix: view.transform, clip: [0, 0, view.width, view.height],
      fill: '#000000', stroke: '#000000', alpha: 1, strokeAlpha: 1, weight: 1 };
    let path = null, clipping = false, rectangle = false;
    let font = '', line = identity, rise = 0, leading = 0;
    const fills = [], strokes = [];
    const text = new Map();

    function finish(fill, stroke) {
      if (path && rectangle) {
        const [x, y, right, bottom] = intersect(path, state.clip);
        if (right > x && bottom > y) {
          const rect = { x, y, w: right - x, h: bottom - y };
          if (fill && state.alpha > .02) fills.push({ ...rect, fill: state.fill });
          if (stroke && state.strokeAlpha > .02) {
            const factor = Math.hypot(state.matrix[0], state.matrix[1]);
            strokes.push({ ...rect, color: state.stroke, width: state.weight * factor });
          }
        }
      }
      if (path && clipping) state.clip = intersect(state.clip, path);
      path = null;
      clipping = false;
      rectangle = false;
    }

    for (let i = 0; i < ops.fnArray.length; i++) {
      const name = names[ops.fnArray[i]], args = ops.argsArray[i];
      switch (name) {
        case 'save': stack.push(state); state = { ...state }; break;
        case 'restore': case 'paintFormXObjectEnd': state = stack.pop() || state; break;
        case 'transform': state.matrix = multiply(state.matrix, args); break;
        case 'paintFormXObjectBegin':
          stack.push(state); state = { ...state };
          if (args[0]) state.matrix = multiply(state.matrix, args[0]);
          if (args[1]) state.clip = intersect(state.clip, bounds(state.matrix, args[1]));
          break;
        case 'setFillRGBColor': state.fill = color(args); break;
        case 'setStrokeRGBColor': state.stroke = color(args); break;
        case 'setLineWidth': state.weight = args[0]; break;
        case 'setGState':
          for (const [key, value] of args[0]) {
            if (key === 'ca') state.alpha = value;
            if (key === 'CA') state.strokeAlpha = value;
          }
          break;
        case 'constructPath': {
          const commands = args[0], box = args[2];
          if (box?.length === 4 && Array.from(box).every(Number.isFinite)) {
            const [minX, maxX, minY, maxY] = box;
            path = union(path, bounds(state.matrix, [minX, minY, maxX, maxY]));
            // Square-corner and rounded rectangles both contain straight edges.
            rectangle ||= commands.includes(codes.rectangle) ||
              (commands.includes(codes.closePath) && commands.filter(command => command === codes.lineTo).length >= 3);
          }
          break;
        }
        case 'clip': case 'eoClip': clipping = true; break;
        case 'fill': case 'eoFill': finish(true, false); break;
        case 'stroke': case 'closeStroke': finish(false, true); break;
        case 'fillStroke': case 'eoFillStroke': case 'closeFillStroke': case 'closeEOFillStroke': finish(true, true); break;
        case 'endPath': finish(false, false); break;
        case 'beginText': line = identity; break;
        case 'setFont': font = args[0]; break;
        case 'setTextMatrix': line = args; break;
        case 'setTextRise': rise = args[0]; break;
        case 'setLeading': leading = args[0]; break;
        case 'setLeadingMoveText':
          leading = -args[1];
          line = multiply(line, [1, 0, 0, 1, args[0], args[1]]);
          break;
        case 'moveText': line = multiply(line, [1, 0, 0, 1, args[0], args[1]]); break;
        case 'nextLine': line = multiply(line, [1, 0, 0, 1, 0, -leading]); break;
        case 'showText': case 'showSpacedText': {
          const [x, y] = point(multiply(state.matrix, line), 0, rise);
          const row = Math.round(y);
          const key = font + ':' + row;
          const runs = text.get(key) || [];
          if (!runs.length || runs.at(-1).fill !== state.fill) runs.push({ x, y, fill: state.fill });
          text.set(key, runs);
          break;
        }
      }
    }
    return {
      fills, strokes,
      textColor(font, x, y, size) {
        const round = Math.round(y);
        const runs = [round - 1, round, round + 1].flatMap(at => text.get(font + ':' + at) || []);
        let winner, distance = Infinity;
        for (const run of runs) {
          const delta = Math.abs(run.x - x) + 4 * Math.abs(run.y - y);
          if (delta < distance) { winner = run; distance = delta; }
        }
        return distance < Math.max(17, size * 1.8) ? winner.fill : '#1c2430';
      },
    };
  }

  function contains(rect, item) {
    return item.x >= rect.x - 1 && item.x1 <= rect.x + rect.w + 1 &&
      item.y >= rect.y - 1 && item.y1 <= rect.y + rect.h + 1;
  }

  function boxesFor(paint, lines, view, newId) {
    const fills = paint.fills.filter(r => r.h > 18 && r.w > .6 && r.h < view.height * .88);
    const backgrounds = fills.filter(r => r.w > view.width * .28 && r.w < view.width * .985);
    const boxes = [];
    for (const rect of backgrounds) {
      const inside = lines.filter(line => contains(rect, line));
      if (!inside.length) continue;
      const sameSize = other => other !== rect && Math.abs(other.y - rect.y) < 4 && Math.abs(other.h - rect.h) < 6;
      // A wider backing fill and a clipped, thin fill are two ways PDFs paint a left border.
      const backing = backgrounds.find(other => sameSize(other) && other.x < rect.x - .4 &&
        rect.x - other.x <= 10 && other.x + other.w >= rect.x + rect.w - 2);
      if (backgrounds.some(other => sameSize(other) && other.x > rect.x + .4 && other.x - rect.x <= 10 &&
          other.x + other.w <= rect.x + rect.w + 2 && other.w < rect.w)) continue;
      const bar = fills.find(other => sameSize(other) && other.fill !== rect.fill && other.w <= 12 &&
        other.x <= rect.x + 2 && other.x + other.w >= rect.x - 2 && Math.abs(other.x - rect.x) <= 12);
      const outline = paint.strokes.find(other => Math.abs(other.x - rect.x) < 2 && Math.abs(other.w - rect.w) < 4 &&
        Math.abs(other.y - rect.y) < 2 && Math.abs(other.h - rect.h) < 4);
      const edge = bar?.x ?? backing?.x ?? rect.x;
      const borderWidth = bar?.w ?? (backing ? rect.x - backing.x : outline?.width ?? 0);
      const left = Math.max(0, Math.min(...inside.map(line => line.x)) - edge - borderWidth);
      const right = Math.max(0, rect.x + rect.w - Math.max(...inside.map(line => line.x1)));
      const top = Math.max(0, Math.min(...inside.map(line => line.y)) - rect.y);
      const bottom = Math.max(0, rect.y + rect.h - Math.max(...inside.map(line => line.y1)));
      boxes.push({
        id: newId(), ...rect, edge, background: rect.fill,
        border: bar?.fill ?? backing?.fill ?? outline?.color ?? rect.fill, borderWidth,
        outline: !bar && !backing && Boolean(outline),
        padding: left, pdfPadding: [top, Math.min(right, left + borderWidth), bottom, left],
      });
    }
    return boxes.sort((a, b) => a.w * a.h - b.w * b.h);
  }

  return { multiply, point, readPaint, boxesFor, contains };
})();
