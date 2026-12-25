// Boxes on a grid with right-angle links between their sides: the layout
// shared/chat-view-xml.md asks the model to compute by hand (columns of boxes
// with free gutters between them, related boxes in neighbouring columns, a
// box with many links in the middle), done in code.
//
// 1. Placement: every box gets a cell of a cols × rows grid. The cost of a
//    link is lowest for boxes side by side in neighbouring columns, higher
//    for boxes stacked in one column, highest for a link that has to cross a
//    column. A steepest-descent search over swaps of two cells, from a few
//    deterministic starts, finds a cheap placement.
// 2. Routing: a link between neighbouring columns runs out of one box's side,
//    along its own vertical track in the gutter between them, and into the
//    other box's side; a link within a column leaves and enters on the same
//    side (a "C"); a link across columns runs through the gap between two
//    rows. Every link gets its own track, gutters and gaps grow with the
//    number of tracks, and the tracks of a gutter are ordered for the fewest
//    crossings.
//
// Deterministic: the same boxes and links give the same result.

const STUB = 24; // straight run at each box side, room for the ER markers and arrowheads
const TRACK = 14; // between tracks in a gutter
const LANE = 12; // between tracks in a gap between rows
const SPREAD = 10; // between links that end on one row, room for the ER markers
const REFINE_ALL_MAX = 10; // up to this many boxes, every start is refined
// Work limits of one swap search, so that a large schema can't hold up the
// server or the viewer: a search stops once the swaps it tried, weighted by
// what trying one costs, reach the limit, and keeps the best placement found
// so far. Trying a swap by the link costs costs one unit per link, by the
// routed result about one per pair of links (the crossings). With hardly any
// relations the boxes set the limit instead: a round tries every pair of
// them, and each try looks at every row. Up to 16 tables with the usual
// number of relations no limit is reached, nor without relations up to about
// 150; above, a schema takes about a second, one with hardly any relations a few.
const LINK_WORK = 2e6;
const ROUTE_WORK = 1e6;
const BOX_WORK = 1.5e10;

/**
 * The cost of a link between two cells.
 */
export function linkCost(ca, cb, cols)
{
  const dc = Math.abs((ca % cols) - (cb % cols));
  const dr = Math.abs(Math.floor(ca / cols) - Math.floor(cb / cols));

  if (dc === 0)
  {
    return 1.6 + 1.2 * (dr - 1);
  }

  if (dc === 1)
  {
    return 0.8 * dr;
  }

  return 3 * (dc - 1) + 1 + 0.5 * dr;
}

function totalCost(cellOf, links, cols)
{
  let c = 0;

  for (const l of links)
  {
    c += linkCost(cellOf[l.a], cellOf[l.b], cols);
  }

  return c;
}

// Steepest descent over swaps of two cells (a box with a box, or with an
// empty cell). objective(cellOf) → lower is better. After maxTries swaps
// tried, the best one found in the round so far is made and the search ends.
// objective(cellOf, sizes) also gets the sizes of the rows and columns where
// measure(cellOf, boxAt) → {swap, undo} knows them without measuring every
// box again (swapSizes()).
function improve(cellOf, objective, cells, maxTries, measure, sizesOnly)
{
  const n = cellOf.length;
  const boxAt = new Array(cells).fill(-1);

  cellOf.forEach(function(c, i) { boxAt[c] = i; });

  let cost = objective(cellOf, null);
  let tries = 0;

  for (let round = 0; round < 200 && tries < maxTries; round++)
  {
    const measured = measure(cellOf, boxAt);
    let best = null;

    for (let p = 0; p < cells && tries < maxTries; p++)
    {
      for (let q = p + 1; q < cells && tries < maxTries; q++)
      {
        const i = boxAt[p];
        const j = boxAt[q];

        if (i < 0 && j < 0)
        {
          continue;
        }

        const sizes = measured.swap(p, q);

        tries++;

        // the same rows and columns, and no link moved: the cost stays, where
        // it depends on nothing else
        if (sizes === false && sizesOnly)
        {
          continue;
        }

        if (i >= 0)
        {
          cellOf[i] = q;
        }

        if (j >= 0)
        {
          cellOf[j] = p;
        }

        const c = objective(cellOf, sizes || null);

        measured.undo(p, q);

        if (i >= 0)
        {
          cellOf[i] = p;
        }

        if (j >= 0)
        {
          cellOf[j] = q;
        }

        if (c < cost - 1e-9 && (best == null || c < best.c - 1e-9))
        {
          best = { p: p, q: q, c: c };
        }
      }
    }

    if (best == null)
    {
      break;
    }

    const i = boxAt[best.p];
    const j = boxAt[best.q];

    if (i >= 0)
    {
      cellOf[i] = best.q;
    }

    if (j >= 0)
    {
      cellOf[j] = best.p;
    }

    boxAt[best.p] = j;
    boxAt[best.q] = i;
    cost = best.c;
  }

  return { cellOf: cellOf.slice(0, n), cost: cost };
}

// improve() by the link costs alone, with the same swaps in the same order and
// the same limit: a swap changes only the costs of the two boxes' links, so
// only those are summed for each one tried, which keeps large schemas fast.
function improveByLinks(cellOf, links, cols, cells, maxTries)
{
  const n = cellOf.length;
  const boxAt = new Array(cells).fill(-1);
  const linksOf = Array.from({ length: n }, function() { return []; });

  for (const l of links)
  {
    linksOf[l.a].push(l);

    if (l.b !== l.a)
    {
      linksOf[l.b].push(l);
    }
  }

  cellOf.forEach(function(c, i) { boxAt[c] = i; });

  // the cost of the links of boxes i and j (-1: an empty cell), each once
  const local = function(i, j)
  {
    let c = 0;

    if (i >= 0)
    {
      for (const l of linksOf[i])
      {
        c += linkCost(cellOf[l.a], cellOf[l.b], cols);
      }
    }

    if (j >= 0)
    {
      for (const l of linksOf[j])
      {
        if (l.a !== i && l.b !== i)
        {
          c += linkCost(cellOf[l.a], cellOf[l.b], cols);
        }
      }
    }

    return c;
  };

  let cost = totalCost(cellOf, links, cols);
  let tries = 0;

  for (let round = 0; round < 200 && tries < maxTries; round++)
  {
    let best = null;

    for (let p = 0; p < cells && tries < maxTries; p++)
    {
      for (let q = p + 1; q < cells && tries < maxTries; q++)
      {
        const i = boxAt[p];
        const j = boxAt[q];

        if (i < 0 && j < 0)
        {
          continue;
        }

        const before = local(i, j);

        if (i >= 0)
        {
          cellOf[i] = q;
        }

        if (j >= 0)
        {
          cellOf[j] = p;
        }

        const c = cost - before + local(i, j);
        tries++;

        if (i >= 0)
        {
          cellOf[i] = p;
        }

        if (j >= 0)
        {
          cellOf[j] = q;
        }

        if (c < cost - 1e-9 && (best == null || c < best.c - 1e-9))
        {
          best = { p: p, q: q, c: c };
        }
      }
    }

    if (best == null)
    {
      break;
    }

    const i = boxAt[best.p];
    const j = boxAt[best.q];

    if (i >= 0)
    {
      cellOf[i] = best.q;
    }

    if (j >= 0)
    {
      cellOf[j] = best.p;
    }

    boxAt[best.p] = j;
    boxAt[best.q] = i;
    // summed in full, as improve() does
    cost = totalCost(cellOf, links, cols);
  }

  return { cellOf: cellOf.slice(0, n), cost: cost };
}

// How high the rows and how wide the columns of the grid are, and how far
// alignRows() moves each box down in its row.
function gridSizes(boxes, links, grid)
{
  const cols = grid.cols;
  const width = new Float64Array(cols);
  const height = new Float64Array(grid.rows);
  const shift = (grid.align === false) ? new Float64Array(boxes.length) : alignRows(boxes, links, grid);

  for (let i = 0; i < boxes.length; i++)
  {
    const c = grid.cellOf[i] % cols;
    const r = Math.floor(grid.cellOf[i] / cols);

    width[c] = Math.max(width[c], boxes[i].w);
    height[r] = Math.max(height[r], shift[i] + boxes[i].h);
  }

  return { width: width, height: height, shift: shift };
}

// For every cell the largest size of the others in its row or column.
function largestOther(size, lineOf, lines)
{
  const first = new Float64Array(lines);
  const second = new Float64Array(lines);

  size.forEach(function(s, p)
  {
    const l = lineOf(p);

    second[l] = Math.max(second[l], Math.min(s, first[l]));
    first[l] = Math.max(first[l], s);
  });

  return size.map(function(s, p) { return s === first[lineOf(p)] ? second[lineOf(p)] : first[lineOf(p)]; });
}

// The sizes of the grid while improve() tries its swaps. In a schema with
// many tables and few relations most swaps are of two boxes without links (or
// an empty cell): they move no link, and only the two rows and columns they
// are in can change, so those are measured alone. swap(p, q) → the sizes after
// it, false where they stay as they are, null for a box with links: that one
// is measured in full. undo(p, q) takes the change back.
function swapSizes(boxes, links, grid)
{
  const cols = grid.cols;
  const linked = new Array(boxes.length).fill(false);

  for (const l of links)
  {
    linked[l.a] = true;
    linked[l.b] = true;
  }

  return function(cellOf, boxAt)
  {
    const sizes = gridSizes(boxes, links, Object.assign({}, grid, { cellOf: cellOf }));
    const rowOf = function(p) { return Math.floor(p / cols); };
    const colOf = function(p) { return p % cols; };
    const free = boxAt.map(function(i) { return i < 0 || !linked[i]; });
    const h = Float64Array.from(boxAt, function(i) { return i < 0 ? 0 : sizes.shift[i] + boxes[i].h; });
    const w = Float64Array.from(boxAt, function(i) { return i < 0 ? 0 : boxes[i].w; });
    const restOfRow = largestOther(h, rowOf, grid.rows);
    const restOfCol = largestOther(w, colOf, cols);

    const swap = function(p, q)
    {
      if (!free[p] || !free[q])
      {
        return null;
      }

      const rp = rowOf(p);
      const rq = rowOf(q);
      const cp = colOf(p);
      const cq = colOf(q);
      const hp = (rp === rq) ? sizes.height[rp] : Math.max(restOfRow[p], h[q]);
      const hq = (rp === rq) ? sizes.height[rq] : Math.max(restOfRow[q], h[p]);
      const wp = (cp === cq) ? sizes.width[cp] : Math.max(restOfCol[p], w[q]);
      const wq = (cp === cq) ? sizes.width[cq] : Math.max(restOfCol[q], w[p]);

      if (hp === sizes.height[rp] && hq === sizes.height[rq] && wp === sizes.width[cp] && wq === sizes.width[cq])
      {
        return false;
      }

      sizes.height[rp] = hp;
      sizes.height[rq] = hq;
      sizes.width[cp] = wp;
      sizes.width[cq] = wq;

      return sizes;
    };
    const undo = function(p, q)
    {
      for (const c of [p, q])
      {
        sizes.height[rowOf(c)] = Math.max(restOfRow[c], h[c]);
        sizes.width[colOf(c)] = Math.max(restOfCol[c], w[c]);
      }
    };

    return { swap: swap, undo: undo };
  };
}

function degrees(n, links)
{
  const d = new Array(n).fill(0);

  for (const l of links)
  {
    d[l.a]++;
    d[l.b]++;
  }

  return d;
}

// Boxes in breadth-first order from the box with the most links.
function bfsOrder(n, links)
{
  const deg = degrees(n, links);
  const adj = Array.from({ length: n }, function() { return []; });

  for (const l of links)
  {
    adj[l.a].push(l.b);
    adj[l.b].push(l.a);
  }

  const seen = new Array(n).fill(false);
  const order = [];
  const byDegree = Array.from({ length: n }, function(_, i) { return i; })
    .sort(function(a, b) { return deg[b] - deg[a] || a - b; });

  for (const root of byDegree)
  {
    if (seen[root])
    {
      continue;
    }

    const queue = [root];
    seen[root] = true;

    while (queue.length)
    {
      const v = queue.shift();
      order.push(v);

      for (const w of adj[v].slice().sort(function(a, b) { return deg[b] - deg[a] || a - b; }))
      {
        if (!seen[w])
        {
          seen[w] = true;
          queue.push(w);
        }
      }
    }
  }

  return order;
}

/**
 * Places the boxes on a grid of grid.cols columns: first by the cost of the
 * links, then, if given, by refine(cellOf, rows, sizes) (the routed result:
 * crossings, lines on one another), starting from the best placement of the
 * first search. boxes, links and grid are those of routeGrid(), which takes
 * the sizes as grid.sizes. With grid.sizesOnly, refine depends only on the
 * sizes of the rows and columns and on where the boxes with links are, so a
 * swap that changes neither isn't tried.
 *
 * @returns {{cellOf: number[], cost: number, score: number, rows: number}}
 */
export function placeOnGrid(boxes, links, grid, refine)
{
  const n = boxes.length;
  const cols = grid.cols;
  const rows = Math.ceil(n / cols);
  const cells = rows * cols;
  const starts = [];

  // model order, row by row
  starts.push(Array.from({ length: n }, function(_, i) { return i; }));

  // breadth-first from the busiest box, filled from the middle of the grid
  const centre = { r: (rows - 1) / 2, c: (cols - 1) / 2 };
  const byCentre = Array.from({ length: cells }, function(_, i) { return i; }).sort(function(a, b)
  {
    const da = Math.abs(Math.floor(a / cols) - centre.r) + Math.abs((a % cols) - centre.c);
    const db = Math.abs(Math.floor(b / cols) - centre.r) + Math.abs((b % cols) - centre.c);

    return da - db || a - b;
  });
  const order = bfsOrder(n, links);
  const fromCentre = new Array(n);

  order.forEach(function(box, k) { fromCentre[box] = byCentre[k]; });
  starts.push(fromCentre);

  // breadth-first, row by row
  const rowMajor = new Array(n);

  order.forEach(function(box, k) { rowMajor[box] = k; });
  starts.push(rowMajor);

  const byLinks = function(cellOf) { return totalCost(cellOf, links, cols); };
  const pairs = Math.max(1, links.length);
  const linkTries = Math.floor(LINK_WORK / pairs);
  const routeTries = Math.floor(Math.min(ROUTE_WORK / (pairs * pairs), BOX_WORK / (n * n)));
  const found = starts.map(function(s) { return improveByLinks(s.slice(), links, cols, cells, linkTries); });
  let best = null;

  for (const r of found)
  {
    if (best == null || r.cost < best.cost - 1e-9)
    {
      best = r;
    }
  }

  let score = best.cost;

  if (refine != null)
  {
    // the routed result from every start: the cheapest placement by the link
    // costs is often not the one with the fewest crossings. Each refinement
    // routes every swap, so larger grids refine the cheapest start only.
    const refineFrom = (n <= REFINE_ALL_MAX) ? found : [best];
    let refined = null;

    for (const f of refineFrom)
    {
      const r = improve(f.cellOf.slice(), function(cellOf, sizes) { return refine(cellOf, rows, sizes); }, cells, routeTries,
        swapSizes(boxes, links, Object.assign({}, grid, { rows: rows })), grid.sizesOnly === true);

      if (refined == null || r.cost < refined.cost - 1e-9)
      {
        refined = r;
      }
    }

    best = { cellOf: refined.cellOf, cost: byLinks(refined.cellOf) };
    score = refined.cost;
  }

  return { cellOf: best.cellOf, cost: best.cost, score: score, rows: rows };
}

// ---------------------------------------------------------------- routing

function permutations(list)
{
  if (list.length <= 1)
  {
    return [list];
  }

  const out = [];

  list.forEach(function(x, i)
  {
    for (const rest of permutations(list.slice(0, i).concat(list.slice(i + 1))))
    {
      out.push([x].concat(rest));
    }
  });

  return out;
}

// Crossings inside one gutter for an order of its segments, left to right.
// A segment is {lo, hi, stubs: [{y, dir: -1 (to the left) | 1}]}. A stub that
// passes another segment's track crosses it; at the height of one of that
// segment's own stubs the two run on one line, which counts as three.
function gutterCrossings(order)
{
  let n = 0;

  for (let i = 0; i < order.length; i++)
  {
    for (let j = 0; j < order.length; j++)
    {
      if (i === j)
      {
        continue;
      }

      const s = order[i];
      const t = order[j];

      for (const st of t.stubs)
      {
        // t's stub passes s's track: t is right of s and leaves to the
        // left, or left of s and leaves to the right
        if ((j > i && st.dir < 0) || (j < i && st.dir > 0))
        {
          const own = s.stubs.find(function(ss) { return Math.abs(ss.y - st.y) < 1; });

          if (own != null && own.dir !== st.dir)
          {
            n += 3;
          }
          else if (own == null && st.y > s.lo + 0.5 && st.y < s.hi - 0.5)
          {
            n++;
          }
        }
      }
    }
  }

  return n;
}

function orderGutter(segs, maxBrute)
{
  if (segs.length <= 1)
  {
    return segs;
  }

  if (segs.length <= maxBrute)
  {
    let best = null;

    for (const p of permutations(segs))
    {
      const c = gutterCrossings(p);

      if (best == null || c < best.c)
      {
        best = { p: p, c: c };
      }
    }

    return best.p;
  }

  // more: segments that turn back left first, those that turn back right
  // last, the rest by where they start
  const key = function(s)
  {
    const dirs = s.stubs.map(function(t) { return t.dir; });

    return dirs.every(function(d) { return d < 0; }) ? 0 : dirs.every(function(d) { return d > 0; }) ? 2 : 1;
  };

  return segs.slice().sort(function(a, b) { return key(a) - key(b) || a.lo - b.lo || a.hi - b.hi; });
}

// Boxes side by side in one row of the grid are moved down against each
// other so that the rows a link joins are at one height and the link is a
// straight line. Links are taken in order; one that would contradict the
// shifts already set (a second link between the same two boxes) or move a
// box more than grid.maxShift down is left as it is. Returns the shift of
// every box from the top of its grid row.
function alignRows(boxes, links, grid)
{
  const colOf = function(i) { return grid.cellOf[i] % grid.cols; };
  const rowOf = function(i) { return Math.floor(grid.cellOf[i] / grid.cols); };
  const shift = new Float64Array(boxes.length);
  const maxShift = (grid.maxShift != null) ? grid.maxShift : 3 * (grid.rowHeight || 26);
  const joined = links.filter(function(l) { return rowOf(l.a) === rowOf(l.b) && Math.abs(colOf(l.a) - colOf(l.b)) === 1; });

  // components of boxes whose relative heights are fixed: root and offset,
  // and the highest and lowest box of each from its root
  const root = new Map();
  const off = new Map();
  const low = new Map();
  const high = new Map();

  for (const l of joined)
  {
    for (const i of [l.a, l.b])
    {
      root.set(i, i);
      off.set(i, 0);
      low.set(i, 0);
      high.set(i, 0);
    }
  }

  const find = function(i)
  {
    let d = 0;

    while (root.get(i) !== i)
    {
      d += off.get(i);
      i = root.get(i);
    }

    return { r: i, d: d };
  };

  for (const l of joined)
  {
    const fa = find(l.a);
    const fb = find(l.b);
    // wanted: y(b) - y(a) = ya - yb, y(i) = y(root) + d(i)
    const want = l.ya - l.yb;

    if (fa.r === fb.r)
    {
      continue;
    }

    // attach b's component to a's: y(rb) = y(ra) + fa.d + want - fb.d
    const delta = fa.d + want - fb.d;
    const lo = Math.min(low.get(fa.r), delta + low.get(fb.r));
    const hi = Math.max(high.get(fa.r), delta + high.get(fb.r));

    if (hi - lo > maxShift)
    {
      continue;
    }

    root.set(fb.r, fa.r);
    off.set(fb.r, delta);
    low.set(fa.r, lo);
    high.set(fa.r, hi);
  }

  root.forEach(function(_, i)
  {
    const f = find(i);

    shift[i] = f.d - low.get(f.r);
  });

  return shift;
}

/**
 * Lays out boxes on the grid and routes the links.
 *
 * @param {Array<{w: number, h: number}>} boxes - sizes
 * @param {Array<{a: number, b: number, ya: number, yb: number}>} links -
 *   box indexes and the y of each end, from the box's top
 * @param {{cols: number, cellOf: number[], rows: number, gutter?: number,
 *   gap?: number, top?: number, left?: number, maxJog?: number, fast?: boolean,
 *   outer?: boolean, align?: boolean, rowHeight?: number, maxShift?: number,
 *   sizes?: ?object}}
 *   grid - fast: try fewer track orders and leave out the boxes' positions
 *   (while searching placements); outer: links within the first or last column
 *   run outside the grid; align: false keeps every box at the top of its grid
 *   row; sizes: those of gridSizes(), where they are known
 * @returns {{pos: ?Array<{x: number, y: number}>, routes: Array<{points:
 *   Array<{x: number, y: number}>, sideA: string, sideB: string, dyB: number}>,
 *   width: number, height: number}}
 */
export function routeGrid(boxes, links, grid)
{
  const cols = grid.cols;
  const rows = grid.rows;
  const minGutter = grid.gutter || 100;
  const minGap = Number.isFinite(grid.gap) ? grid.gap : 40;
  const colOf = function(i) { return grid.cellOf[i] % cols; };
  const rowOf = function(i) { return Math.floor(grid.cellOf[i] / cols); };
  const gutterSegs = Array.from({ length: cols + 1 }, function() { return []; });
  const gapLanes = new Map(); // gap → its lanes, only the gaps that have some
  const plans = [];

  // 1. which gutters and gaps each link uses
  links.forEach(function(l, k)
  {
    const ca = colOf(l.a);
    const cb = colOf(l.b);
    const dc = cb - ca;
    const plan = { k: k, l: l };

    if (dc === 0)
    {
      const left = ca;
      const right = ca + 1;
      const inner = function(g) { return g > 0 && g < cols; };
      let g;

      // a box in the first or last column: the inner gutter, or with
      // grid.outer the free side outside the grid, where the line crosses
      // nothing
      if (inner(right) && !inner(left))
      {
        g = grid.outer ? left : right;
      }
      else if (inner(left) && !inner(right))
      {
        g = grid.outer ? right : left;
      }
      else
      {
        g = (gutterSegs[left].length < gutterSegs[right].length) ? left : right;
      }

      const side = (g === right) ? "EAST" : "WEST";
      plan.kind = "same";
      plan.gutter = g;
      plan.sideA = side;
      plan.sideB = side;
      plan.seg = { k: k, stubs: null };
      gutterSegs[g].push(plan.seg);
    }
    else if (Math.abs(dc) === 1)
    {
      plan.kind = "next";
      plan.gutter = Math.max(ca, cb);
      plan.sideA = (dc > 0) ? "EAST" : "WEST";
      plan.sideB = (dc > 0) ? "WEST" : "EAST";
      plan.seg = { k: k, stubs: null };
      gutterSegs[plan.gutter].push(plan.seg);
    }
    else
    {
      const ra = rowOf(l.a);
      const rb = rowOf(l.b);
      plan.kind = "across";
      plan.sideA = (dc > 0) ? "EAST" : "WEST";
      plan.sideB = (dc > 0) ? "WEST" : "EAST";
      plan.gutterA = (dc > 0) ? ca + 1 : ca;
      plan.gutterB = (dc > 0) ? cb : cb + 1;
      plan.gap = Math.min(ra, rb) + 1;
      plan.segA = { k: k, stubs: null };
      plan.segB = { k: k, stubs: null };
      plan.lane = { k: k };
      gutterSegs[plan.gutterA].push(plan.segA);
      gutterSegs[plan.gutterB].push(plan.segB);

      if (!gapLanes.has(plan.gap))
      {
        gapLanes.set(plan.gap, []);
      }

      gapLanes.get(plan.gap).push(plan.lane);
    }

    plans.push(plan);
  });

  // 2. sizes of gutters and gaps, then the boxes' positions
  const gutterWidth = gutterSegs.map(function(segs, g)
  {
    const need = segs.length > 0 ? 2 * STUB + (segs.length - 1) * TRACK : 0;

    return (g > 0 && g < cols) ? Math.max(minGutter, need) : need;
  });
  const gapHeight = new Float64Array(rows + 1).fill(Math.max(0, minGap));

  gapHeight[0] = 0;
  gapHeight[rows] = 0;
  gapLanes.forEach(function(lanes, h) { gapHeight[h] = Math.max(gapHeight[h], 32 + (lanes.length - 1) * LANE); });

  const sizes = grid.sizes || gridSizes(boxes, links, grid);
  const colWidth = sizes.width;
  const rowHeight = sizes.height;
  const shift = sizes.shift;

  const colX = [];
  let x = (grid.left || 0) + gutterWidth[0];

  for (let c = 0; c < cols; c++)
  {
    colX.push(x);
    x += colWidth[c] + gutterWidth[c + 1];
  }

  const width = x - (grid.left || 0);
  const rowY = [];
  let y = (grid.top || 0) + gapHeight[0];

  for (let r = 0; r < rows; r++)
  {
    rowY.push(y);
    y += rowHeight[r] + gapHeight[r + 1];
  }

  const height = y - (grid.top || 0);
  const posOf = function(i)
  {
    return { x: colX[colOf(i)] + (colWidth[colOf(i)] - boxes[i].w) / 2, y: rowY[rowOf(i)] + shift[i] };
  };
  const port = function(i, side, dy)
  {
    const pos = posOf(i);

    return { x: pos.x + (side === "EAST" ? boxes[i].w : 0), y: pos.y + dy };
  };
  // the left and right edge of each gutter
  const gutterSpan = function(g)
  {
    const lo = (g === 0) ? (grid.left || 0) : colX[g - 1] + colWidth[g - 1];
    const hi = (g === cols) ? lo + gutterWidth[g] : colX[g];

    return { lo: lo, hi: hi };
  };
  const gapSpan = function(h)
  {
    const lo = (h === 0) ? (grid.top || 0) : rowY[h - 1] + rowHeight[h - 1];

    return { lo: lo, hi: lo + gapHeight[h] };
  };

  // 3. lanes in the gaps (by where they start), then the ends of every
  // gutter segment
  gapLanes.forEach(function(lanes, h)
  {
    const span = gapSpan(h);
    const sorted = lanes.slice().sort(function(a, b)
    {
      const pa = plans[a.k];
      const pb = plans[b.k];

      return Math.min(pa.gutterA, pa.gutterB) - Math.min(pb.gutterA, pb.gutterB) || a.k - b.k;
    });
    const first = (span.lo + span.hi) / 2 - (sorted.length - 1) * LANE / 2;

    sorted.forEach(function(lane, i) { lane.y = first + i * LANE; });
  });

  // links that end at the same point (several relations to one key row)
  // get their own points on it, ordered by where they come from, so no two
  // share a stub or a track
  const ends = new Map();

  for (const p of plans)
  {
    p.offA = 0;
    p.offB = 0;
    const baseA = port(p.l.a, p.sideA, p.l.ya);
    const baseB = port(p.l.b, p.sideB, p.l.yb);
    const add = function(box, side, y, end, far)
    {
      const key = box + "|" + side + "|" + Math.round(y);

      if (!ends.has(key))
      {
        ends.set(key, []);
      }

      ends.get(key).push({ p: p, end: end, far: far });
    };

    add(p.l.a, p.sideA, p.l.ya, "A", baseB.y);
    add(p.l.b, p.sideB, p.l.yb, "B", baseA.y);
  }

  const room = (grid.rowHeight || 26) - 6;

  ends.forEach(function(list)
  {
    if (list.length < 2)
    {
      return;
    }

    const step = Math.min(SPREAD, room / (list.length - 1));
    list.sort(function(u, v) { return u.far - v.far || u.p.k - v.p.k; });
    list.forEach(function(e, j)
    {
      e.p["off" + e.end] = (j - (list.length - 1) / 2) * step;
    });
  });

  for (const p of plans)
  {
    const pa = port(p.l.a, p.sideA, p.l.ya + p.offA);
    const pb = port(p.l.b, p.sideB, p.l.yb + p.offB);
    p.pa = pa;
    p.pb = pb;

    if (p.kind === "same")
    {
      const d = (p.sideA === "EAST") ? -1 : 1;
      p.seg.lo = Math.min(pa.y, pb.y);
      p.seg.hi = Math.max(pa.y, pb.y);
      p.seg.stubs = [{ y: pa.y, dir: d }, { y: pb.y, dir: d }];
    }
    else if (p.kind === "next")
    {
      // the stub toward a, and toward b
      p.seg.lo = Math.min(pa.y, pb.y);
      p.seg.hi = Math.max(pa.y, pb.y);
      p.seg.stubs = [{ y: pa.y, dir: pa.x < pb.x ? -1 : 1 }, { y: pb.y, dir: pa.x < pb.x ? 1 : -1 }];
    }
    else
    {
      const toB = (pb.x > pa.x) ? 1 : -1;
      p.segA.lo = Math.min(pa.y, p.lane.y);
      p.segA.hi = Math.max(pa.y, p.lane.y);
      p.segA.stubs = [{ y: pa.y, dir: -toB }, { y: p.lane.y, dir: toB }];
      p.segB.lo = Math.min(pb.y, p.lane.y);
      p.segB.hi = Math.max(pb.y, p.lane.y);
      p.segB.stubs = [{ y: p.lane.y, dir: -toB }, { y: pb.y, dir: toB }];
    }
  }

  // 4. tracks: a straight link between neighbours needs none
  const maxJog = grid.maxJog || 0;

  for (const p of plans)
  {
    if (p.kind === "next" && Math.abs(p.pa.y - p.pb.y) <= maxJog)
    {
      p.straight = true;
    }
  }

  gutterSegs.forEach(function(segs, g)
  {
    const span = gutterSpan(g);
    const ordered = orderGutter(segs.filter(function(s) { return !plans[s.k].straight; }), grid.fast ? 3 : 6);
    const first = (span.lo + span.hi) / 2 - (ordered.length - 1) * TRACK / 2;

    ordered.forEach(function(s, i) { s.x = first + i * TRACK; });
  });

  // 5. the routes
  const routes = plans.map(function(p)
  {
    const pa = p.pa;
    const pb = p.pb;
    let points;
    let dyB = p.offB;

    if (p.straight)
    {
      dyB = p.offB + pa.y - pb.y;
      points = [pa, { x: pb.x, y: pa.y }];
    }
    else if (p.kind === "same" || p.kind === "next")
    {
      points = [pa, { x: p.seg.x, y: pa.y }, { x: p.seg.x, y: pb.y }, pb];
    }
    else
    {
      points = [pa, { x: p.segA.x, y: pa.y }, { x: p.segA.x, y: p.lane.y }, { x: p.segB.x, y: p.lane.y },
        { x: p.segB.x, y: pb.y }, pb];
    }

    return { points: points, sideA: p.sideA, sideB: p.sideB, dyA: p.offA, dyB: dyB };
  });

  const pos = grid.fast ? null : boxes.map(function(_, i) { return posOf(i); });

  return { pos: pos, routes: routes, width: width, height: height };
}
