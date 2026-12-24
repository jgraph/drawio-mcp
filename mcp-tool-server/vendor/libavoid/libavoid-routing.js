/*
 * libavoid-routing.js — the draw.io routing core over the libavoid solver.
 * Hand-authored; engine-agnostic (takes the `Avoid` namespace as a parameter,
 * so it works whether the host loads libavoid as WASM or pure JS) and never
 * changes with the libavoid build.
 *
 * CANONICAL SOURCE: this file (drawio-dev js/libavoid-js/). drawio-mcp vendors
 * verbatim copies (mcp-app-server/vendor/libavoid/ and
 * mcp-tool-server/vendor/libavoid/) — copy this file over when it changes.
 *
 * A plain script defining globalThis.AvoidRouting, so the SAME artifact is:
 *  - concatenated into extensions.min.js here (glue → wasm → loader → this →
 *    the Closure-compiled LibavoidRouting editor binding),
 *  - inlined into (or CDN-loaded by) the drawio-mcp app-server viewer,
 *  - side-effect imported from Node by the drawio-mcp tool server
 *    (import the file, then read globalThis.AvoidRouting).
 * It does not depend on the glue/loader — every entry point takes the Avoid
 * namespace as a parameter — and must stay dependency-free (no mxGraph, no
 * DOM): anything editor-specific belongs in js/diagramly/LibavoidRouting.js.
 *
 * libavoid API gotchas baked in here (empirically verified against the
 * vendored build, libavoid-js 0.5.0-beta.5):
 *  - Router flag is an integer: RouterFlag.OrthogonalRouting.value
 *  - setRoutingParameter takes the enum OBJECT (RoutingParameter.x), not
 *    .value (the integer silently no-ops and routes run flush against boxes)
 *  - cleanup is router.delete() (embind), not Avoid.destroy()
 *  - Point/Rectangle/ConnEnd/Checkpoint(+vector) are embind wrappers COPIED
 *    into the objects they parameterize and NOT freed by router.delete();
 *    free each temporary with .delete()
 *  - displayRoute() and PolyLine.at() return a fresh OWNED copy per call in
 *    this build, but an unowned reference in draw.io's own binding
 *    (drawio-libavoid) — read routes through readRoute, which frees exactly
 *    the copies. A leaked copy changes later routes: libavoid breaks ties
 *    by object address, and leaks move where the next solve allocates
 *  - a directed ShapeConnectionPin gives the route NO minimum straight
 *    lead-out (it may turn at the anchor and run flush along the shape); a
 *    minimum stub needs a routing checkpoint at the stub tip. Checkpoint
 *    DIRECTION flags have an inverted vertical convention in this build —
 *    use plain 1-arg checkpoints only.
 *  - setRoutingCheckpoints does not queue the connector for rerouting in
 *    draw.io's own build (drawio-libavoid; the libavoid-js WASM build
 *    does), so a processTransaction after it keeps the old route: set an
 *    end of the connector again (setSourceEndpoint) to queue it
 */
(function()
{
	var AvoidRouting = {};

	// libavoid ConnDirFlags (the enum isn't exposed by the JS bindings): a
	// bitmask of the directions a connector may approach an endpoint.
	AvoidRouting.DIR = {up: 1, down: 2, left: 4, right: 8, all: 15};

	/**
	 * Clamp to [0,1] — the ShapeConnectionPin proportional-offset domain.
	 */
	AvoidRouting.clamp01 = function(v)
	{
		return (v < 0) ? 0 : ((v > 1) ? 1 : v);
	};

	/**
	 * ConnDirFlags for a proportional connection point: perpendicular to the
	 * nearest shape edge (x<=0 left, x>=1 right, y<=0 up, y>=1 down), else any
	 * direction.
	 */
	AvoidRouting.dirForPoint = function(x, y)
	{
		var DIR = AvoidRouting.DIR;
		var d = 0;

		if (x <= 0) { d |= DIR.left; }
		else if (x >= 1) { d |= DIR.right; }

		if (y <= 0) { d |= DIR.up; }
		else if (y >= 1) { d |= DIR.down; }

		return (d != 0) ? d : DIR.all;
	};

	/**
	 * A fixed connection point as a routing constraint {x, y, dir}: the
	 * proportional position clamped to [0,1] (some shapes' connection points
	 * sit slightly outside, e.g. a hexagon tip at y=-0.017, which
	 * ShapeConnectionPin rejects) plus the ConnDirFlags direction derived from
	 * the ORIGINAL values so it still points off the correct edge. perimeter
	 * is the edge's exitPerimeter/entryPerimeter (false only when set to 0;
	 * see shapePin). Returns null when either coordinate is missing/not a
	 * number (floating endpoint).
	 */
	AvoidRouting.constraintForPoint = function(x, y, perimeter)
	{
		if (x == null || y == null || isNaN(x) || isNaN(y))
		{
			return null;
		}

		var c = {x: AvoidRouting.clamp01(x), y: AvoidRouting.clamp01(y),
			dir: AvoidRouting.dirForPoint(x, y)};

		// Only false matters (exitPerimeter=0): flips then move the point
		// on a transformed shape (shapePin).
		if (perimeter === false)
		{
			c.perimeter = false;
		}

		return c;
	};

	/**
	 * Proportional pin points for one masked side of bounds b ({x,y,w,h}):
	 * one pin per ~20px of side length (1..9, spread evenly so a single pin
	 * sits at the side midpoint), each directed off its side. Side letters
	 * follow the mxGraph port-constraint vocabulary (N/S/E/W). Used by
	 * computeRoutes' sourceSides/targetSides handling — the pins of all
	 * allowed sides share one pin class, so libavoid picks the side AND the
	 * position that route best. With centred (connectors in lanes) there is
	 * always a pin at the midpoint, one more where their number is even, so
	 * that a single connector can lie in the middle of the side and the lanes
	 * on both sides of it.
	 */
	AvoidRouting.maskPinPoints = function(side, b, centred)
	{
		var DIR = AvoidRouting.DIR;
		var horizontal = (side == 'N' || side == 'S');
		var len = horizontal ? b.w : b.h;
		var n = Math.max(1, Math.min(9, Math.round(len / 20)));
		var pts = [];

		var at = [];

		for (var i = 0; i < n; i++)
		{
			at.push((i + 0.5) / n);
		}

		if (centred && n % 2 == 0)
		{
			at.splice(n / 2, 0, 0.5);
		}

		for (i = 0; i < at.length; i++)
		{
			var f = at[i];

			pts.push((side == 'N') ? {x: f, y: 0, dir: DIR.up} :
				(side == 'S') ? {x: f, y: 1, dir: DIR.down} :
				(side == 'W') ? {x: 0, y: f, dir: DIR.left} :
					{x: 1, y: f, dir: DIR.right});
		}

		return pts;
	};

	/**
	 * How far, in px, freePin moves a pin into its shape: gone when the
	 * waypoints are rounded.
	 */
	AvoidRouting.pinShift = 0.01;

	/**
	 * The point ({x, y}, relative to the bounds b) for the given pin so that it
	 * lies on none of the taken ones, which it is added to: moved across the
	 * side it is on, so that a straight line from it stays one.
	 */
	AvoidRouting.freePin = function(pin, b, taken)
	{
		var dx = (pin.y <= 0 || pin.y >= 1) ? 0 : ((pin.x <= 0.5) ? 1 : -1);
		var dy = (dx != 0) ? 0 : ((pin.y <= 0) ? 1 : -1);
		var point = {x: pin.x, y: pin.y};

		while (taken.some(function(p)
			{
				return Math.abs(p.x - point.x) * b.w < AvoidRouting.pinShift / 2 &&
					Math.abs(p.y - point.y) * b.h < AvoidRouting.pinShift / 2;
			}))
		{
			point.x += dx * AvoidRouting.pinShift / b.w;
			point.y += dy * AvoidRouting.pinShift / b.h;
		}

		taken.push(point);

		return point;
	};

	/**
	 * True when the point lies strictly inside any of the obstacles. A pinned
	 * anchor sits ON its own shape's boundary, so the strict test never
	 * matches the point's own shape.
	 */
	AvoidRouting.insideAny = function(x, y, obstacles)
	{
		if (obstacles != null)
		{
			for (var i = 0; i < obstacles.length; i++)
			{
				var v = obstacles[i];

				if (v != null && x > v.x && x < v.x + v.w && y > v.y && y < v.y + v.h)
				{
					return true;
				}
			}
		}

		return false;
	};

	/**
	 * The stub tip a jetty checkpoint pins the route through: the constrained
	 * anchor on bounds b ({x,y,w,h}), moved jetty px outward along the pin's
	 * single ConnDirFlags direction. Returns {x, y} or null when there is
	 * nothing to enforce: no constraint, non-positive jetty, an ambiguous
	 * direction (corner/interior anchors carry 2+ direction bits), or a tip
	 * inside an obstacle ({x,y,w,h} array) INFLATED by the solve's buffer —
	 * libavoid's orthogonal visibility network stays clear of the buffered
	 * zones, so a checkpoint there is unreachable and libavoid warns
	 * ("Warning: skipping checkpoint for connector ...") on the console and
	 * ignores it; not requesting it keeps the route identical without the
	 * noise. The stub's OWN shape (matched by bounds) is exempt from the
	 * inflation — the pin's lead-out segment crosses its own buffer zone
	 * legitimately (verified against the WASM: no warning there).
	 */
	AvoidRouting.jettyStub = function(constraint, jetty, b, obstacles, buffer)
	{
		if (constraint == null || !(jetty > 0))
		{
			return null;
		}

		var d = constraint.dir;
		var DIR = AvoidRouting.DIR;

		if (d != DIR.up && d != DIR.down && d != DIR.left && d != DIR.right)
		{
			return null;
		}

		var x = b.x + constraint.x * b.w +
			((d == DIR.right) ? jetty : ((d == DIR.left) ? -jetty : 0));
		var y = b.y + constraint.y * b.h +
			((d == DIR.down) ? jetty : ((d == DIR.up) ? -jetty : 0));

		if (obstacles != null)
		{
			var inflate = (buffer > 0) ? buffer : 0;

			for (var i = 0; i < obstacles.length; i++)
			{
				var v = obstacles[i];

				if (v == null ||
					(v.x == b.x && v.y == b.y && v.w == b.w && v.h == b.h))
				{
					continue;
				}

				if (x > v.x - inflate && x < v.x + v.w + inflate &&
					y > v.y - inflate && y < v.y + v.h + inflate)
				{
					return null;
				}
			}
		}

		return {x: x, y: y};
	};

	/**
	 * One end's jetty capped to the clearance toward the OTHER terminal along
	 * the stub's own axis: half the directed gap (stub's base side to the
	 * facing side of the other shape) minus the 4px routing channel — so two
	 * facing stubs can never cross and a capped tip lands on the corridor
	 * channel's boundary; an uncapped stub in a tight gap puts its checkpoint
	 * past the channel and libavoid answers with a self-overlapping hairpin
	 * that nudging splays into flat side-loops. No cap when the end floats,
	 * the anchor is a corner/interior one (2+ direction bits — jettyStub
	 * skips those ends anyway), the stub points away from the other shape, or
	 * the shapes overlap along the stub's axis: such a stub never enters the
	 * pair's corridor, so a narrow gap along the OTHER axis must not shorten
	 * it (only the center segment squeezes through that gap, e.g. an L around
	 * a 15px horizontal gap keeps its full vertical lead-out).
	 */
	AvoidRouting.cappedJetty = function(jetty, constraint, from, to)
	{
		// A dangling (free-point) end has no bounds to measure the gap against.
		if (from == null || to == null)
		{
			return jetty;
		}

		var DIR = AvoidRouting.DIR;
		var d = (constraint != null) ? constraint.dir : 0;
		var dgap = (d == DIR.down) ? to.y - (from.y + from.h) :
			((d == DIR.up) ? from.y - (to.y + to.h) :
			((d == DIR.right) ? to.x - (from.x + from.w) :
			((d == DIR.left) ? from.x - (to.x + to.w) : 0)));

		if (dgap > 0)
		{
			var half = Math.max(2, Math.floor((dgap - 4) / 2));

			if (jetty > half)
			{
				return half;
			}
		}

		return jetty;
	};

	/**
	 * Obstacles minus ENCLOSING shapes: a shape whose bounds fully contain a
	 * routed edge's terminal (and that is not itself a terminal of one of the
	 * edges) is the container/pool/group the terminal lives IN, not something
	 * to route around. Registering it starves the solve of corridors (both
	 * endpoints sit inside a hard obstacle, so routes escape it or degenerate)
	 * and suppresses the terminals' jetty stubs (jettyStub refuses tips inside
	 * any obstacle). Model ancestry is unknown here (this file is model-free),
	 * so containment is geometric: rect-contains-rect, inclusive. Terminals of
	 * the routed edges are never dropped (their ShapeRefs carry the connection
	 * pins). Returns a filtered copy; the input arrays are not modified.
	 */
	AvoidRouting.filterEnclosing = function(vertices, edges)
	{
		if (vertices == null || edges == null || edges.length === 0)
		{
			return vertices;
		}

		var terminalIds = Object.create(null);
		var i;

		for (i = 0; i < edges.length; i++)
		{
			if (edges[i] != null)
			{
				terminalIds[edges[i].source] = true;
				terminalIds[edges[i].target] = true;
			}
		}

		var terminals = [];

		for (i = 0; i < vertices.length; i++)
		{
			var v = vertices[i];

			if (v != null && terminalIds[v.id] === true)
			{
				terminals.push(v);
			}
		}

		var out = [];

		for (i = 0; i < vertices.length; i++)
		{
			var v = vertices[i];

			if (v == null)
			{
				continue;
			}

			var enclosing = false;

			if (terminalIds[v.id] !== true)
			{
				for (var j = 0; j < terminals.length; j++)
				{
					var t = terminals[j];

					if (v.x <= t.x && v.y <= t.y &&
						v.x + v.w >= t.x + t.w && v.y + v.h >= t.y + t.h)
					{
						enclosing = true;
						break;
					}
				}
			}

			if (!enclosing)
			{
				out.push(v);
			}
		}

		return out;
	};

	/**
	 * The transform a shape's style applies to its connection points, from a
	 * plain map of draw.io style values (a parsed style or getCellStyle
	 * result): rotation (degrees, clockwise), direction (north/south/west turn
	 * the shape inside its bounds), flipH/flipV — plus the legacy
	 * stencilFlipH/stencilFlipV when the shape is a stencil (stencil = true),
	 * and anchorPointDirection=0, which keeps the connection points still
	 * under a direction. Returns null for an untransformed shape. Set it as a
	 * vertex's `frame` (computeRoutes, obstacleBounds, shapePin). A rotation
	 * that is not a finite number is none, as in the renderer: Infinity % 360
	 * is NaN, and a pin turned by NaN aborts libavoid.
	 */
	AvoidRouting.shapeFrame = function(style, stencil)
	{
		if (style == null)
		{
			return null;
		}

		var rotation = parseFloat(style.rotation);
		rotation = isFinite(rotation) ? ((rotation % 360) + 360) % 360 : 0;
		var direction = (style.direction == 'north' || style.direction == 'south' ||
			style.direction == 'west') ? style.direction : null;
		var flipH = style.flipH == 1 || (stencil == true && style.stencilFlipH == 1);
		var flipV = style.flipV == 1 || (stencil == true && style.stencilFlipV == 1);

		if (rotation == 0 && direction == null && !flipH && !flipV)
		{
			return null;
		}

		return {rotation: rotation, direction: direction, flipH: flipH, flipV: flipV,
			anchorPointDirection: style.anchorPointDirection == null ||
				style.anchorPointDirection == 1,
			legacy: style.legacyAnchorPoints == null || style.legacyAnchorPoints == 1};
	};

	// {cos, sin} of a clockwise turn in degrees, EXACT for multiples of 90
	// (the common case) so mapped pins land exactly on the box's sides. A
	// turn that is not finite is none, as in shapeFrame (a frame may come
	// from elsewhere).
	function turn(degrees)
	{
		var r = isFinite(degrees) ? ((degrees % 360) + 360) % 360 : 0;

		return (r == 0) ? {cos: 1, sin: 0} : ((r == 90) ? {cos: 0, sin: 1} :
			((r == 180) ? {cos: -1, sin: 0} : ((r == 270) ? {cos: 0, sin: -1} :
			{cos: Math.cos(r * Math.PI / 180), sin: Math.sin(r * Math.PI / 180)})));
	}

	/**
	 * The obstacle box of vertex v ({x,y,w,h,frame?}): the bounding box of its
	 * bounds rotated about their centre by frame.rotation (direction and flips
	 * turn the drawing INSIDE the bounds, so they do not move it). v itself
	 * when it is not rotated.
	 */
	AvoidRouting.obstacleBounds = function(v)
	{
		if (v == null || v.frame == null || !v.frame.rotation)
		{
			return v;
		}

		var t = turn(v.frame.rotation);
		var w = Math.abs(v.w * t.cos) + Math.abs(v.h * t.sin);
		var h = Math.abs(v.w * t.sin) + Math.abs(v.h * t.cos);

		return {id: v.id, x: v.x + (v.w - w) / 2, y: v.y + (v.h - h) / 2, w: w, h: h};
	};

	/**
	 * A pin {x, y, dir, perimeter?} given in vertex v's OWN frame (exitX/exitY,
	 * a declared connection point — proportional, dir and perimeter from
	 * constraintForPoint) mapped to where the shape draws it, as a pin on
	 * obstacleBounds(v). Follows the renderer: draw.io's default
	 * Graph.getLegacyConnectionPoint (frame.legacy) turns a point by the
	 * shape's direction and rotation and applies the flips only to a point
	 * NOT projected on the perimeter (perimeter false, i.e.
	 * exitPerimeter=0) — the projection undoes them; with
	 * legacyAnchorPoints=0, mxGraph.getConnectionPoint flips every point
	 * first. Direction north/south place the point in the bounds with width
	 * and height swapped (in legacy mode only while anchorPointDirection is
	 * on), flips swap with them. The approach direction turns with the
	 * point. The projection itself is not applied, as for unrotated shapes.
	 * Returns pin unchanged when v has no frame. At angles other than
	 * multiples of 90 the point lies inside the box and its direction snaps
	 * to the nearest axis (both at 45).
	 */
	AvoidRouting.shapePin = function(v, pin)
	{
		var f = (v != null) ? v.frame : null;

		if (f == null || pin == null)
		{
			return pin;
		}

		var turned = f.direction == 'north' || f.direction == 'south';
		var swap = turned && (f.anchorPointDirection || !f.legacy);
		var flip = !f.legacy || pin.perimeter === false;
		var flipH = flip && (turned ? f.flipV : f.flipH);
		var flipV = flip && (turned ? f.flipH : f.flipV);
		var dx = (pin.x - 0.5) * (swap ? v.h : v.w);
		var dy = (pin.y - 0.5) * (swap ? v.w : v.h);
		var steps = (f.direction != null && f.anchorPointDirection) ?
			((f.direction == 'north') ? 270 : ((f.direction == 'west') ? 180 : 90)) : 0;
		var t = turn(f.rotation + steps);
		var b = AvoidRouting.obstacleBounds(v);

		function clean(value)
		{
			// Float noise off the exact sides, then the pin domain.
			return AvoidRouting.clamp01(Math.round(value * 1e9) / 1e9);
		}

		dx = flipH ? -dx : dx;
		dy = flipV ? -dy : dy;

		var DIR = AvoidRouting.DIR;
		var bits = [[DIR.up, 0, -1], [DIR.down, 0, 1], [DIR.left, -1, 0], [DIR.right, 1, 0]];
		var dir = 0;

		for (var i = 0; i < bits.length; i++)
		{
			if ((pin.dir & bits[i][0]) != 0)
			{
				var vx = flipH ? -bits[i][1] : bits[i][1];
				var vy = flipV ? -bits[i][2] : bits[i][2];
				var rx = vx * t.cos - vy * t.sin;
				var ry = vx * t.sin + vy * t.cos;

				if (Math.abs(rx) >= Math.abs(ry) - 1e-9)
				{
					dir |= (rx > 0) ? DIR.right : DIR.left;
				}

				if (Math.abs(ry) >= Math.abs(rx) - 1e-9)
				{
					dir |= (ry > 0) ? DIR.down : DIR.up;
				}
			}
		}

		return {x: clean((v.w / 2 + dx * t.cos - dy * t.sin + (v.x - b.x)) / b.w),
			y: clean((v.h / 2 + dx * t.sin + dy * t.cos + (v.y - b.y)) / b.h),
			dir: (dir != 0) ? dir : pin.dir};
	};

	/**
	 * vertices and edges in the frame the solver works in: every vertex with
	 * a frame becomes its obstacle box, and each end on such a vertex has its
	 * constraint and snap points mapped (shapePin). Side masks are taken as
	 * already in that frame (the editor resolves them with
	 * portConstraintRotation). Returns new arrays; the inputs are not
	 * modified, and they come back as they are when nothing is transformed.
	 */
	AvoidRouting.toWorldFrame = function(vertices, edges)
	{
		var framed = Object.create(null);
		var boxes = [];
		var any = false;
		var i, k;

		for (i = 0; i < vertices.length; i++)
		{
			var v = vertices[i];

			if (v != null && v.frame != null)
			{
				framed[v.id] = v;
				any = true;
			}

			boxes.push(AvoidRouting.obstacleBounds(v));
		}

		if (!any)
		{
			return {vertices: vertices, edges: edges};
		}

		function points(v, pts)
		{
			if (pts == null)
			{
				return pts;
			}

			var out = [];

			for (var q = 0; q < pts.length; q++)
			{
				out.push(AvoidRouting.shapePin(v, {x: pts[q].x, y: pts[q].y,
					dir: (pts[q].dir != null) ? pts[q].dir : AvoidRouting.DIR.all,
					perimeter: pts[q].perimeter}));
			}

			return out;
		}

		var mapped = [];

		for (i = 0; i < edges.length; i++)
		{
			var e = edges[i];
			var s = (e != null) ? framed[e.source] : null;
			var t = (e != null) ? framed[e.target] : null;

			if (s == null && t == null)
			{
				mapped.push(e);
				continue;
			}

			var c = {};

			for (k in e)
			{
				c[k] = e[k];
			}

			if (s != null)
			{
				c.sourceConstraint = AvoidRouting.shapePin(s, e.sourceConstraint);
				c.sourcePoints = points(s, e.sourcePoints);
			}

			if (t != null)
			{
				c.targetConstraint = AvoidRouting.shapePin(t, e.targetConstraint);
				c.targetPoints = points(t, e.targetPoints);
			}

			mapped.push(c);
		}

		return {vertices: boxes, edges: mapped};
	};

	/**
	 * Suffix of the id of the obstacle that libavoidLabels adds for the
	 * outside label of a vertex.
	 */
	AvoidRouting.LABEL_SUFFIX = '\u0000label';

	/**
	 * Outside labels (labelPerimeter=1, mxGraphView.getLabelPerimeterSide):
	 * a vertex may carry label = {side, x, y, w, h}, the box of its label
	 * placed outside the shape on side 'N', 'S', 'E' or 'W', in the vertex's
	 * coordinates. Such a vertex routes as the shape grown over the label on
	 * that side, as wide (or tall) as the shape, plus the label's own box as
	 * a second obstacle, so no route crosses the label. An end on the label
	 * side ends at the label's far edge, where mxGraphView.getPerimeterPoint
	 * ends the edge: a floating end gets one pin at the middle of each side,
	 * the label side's at the label's far edge, and the shape's own
	 * connection points move with the grown box. Vertices with a frame
	 * (rotated, turned or flipped) and labels that don't reach beyond the
	 * shape are left as they are. Returns {vertices, edges, any} with new
	 * arrays, or the inputs and any false when no vertex has a label.
	 */
	AvoidRouting.withOutsideLabels = function(vertices, edges)
	{
		var grown = Object.create(null);
		var out = [];
		var any = false;
		var i, k;

		for (i = 0; i < vertices.length; i++)
		{
			var v = vertices[i];
			var l = (v != null && v.frame == null) ? v.label : null;
			var d = (l == null) ? 0 : ((l.side == 'S') ? l.y + l.h - (v.y + v.h) :
				((l.side == 'N') ? v.y - l.y : ((l.side == 'E') ?
				l.x + l.w - (v.x + v.w) : ((l.side == 'W') ? v.x - l.x : 0))));

			if (!(d > 0) || !(l.w > 0) || !(l.h > 0))
			{
				out.push(v);
				continue;
			}

			var g = {id: v.id, x: v.x, y: v.y, w: v.w, h: v.h};

			if (l.side == 'S' || l.side == 'N')
			{
				g.h += d;
				g.y -= (l.side == 'N') ? d : 0;
			}
			else
			{
				g.w += d;
				g.x -= (l.side == 'W') ? d : 0;
			}

			grown[v.id] = {v: v, g: g, side: l.side};
			out.push(g);
			out.push({id: v.id + AvoidRouting.LABEL_SUFFIX, x: l.x, y: l.y, w: l.w, h: l.h});
			any = true;
		}

		if (!any)
		{
			return {vertices: vertices, edges: edges, any: false};
		}

		// A pin of the shape (proportional to v) as a pin of the grown box: a
		// pin on the label side's edge that is projected on the perimeter moves
		// to the label's far edge, like the renderer's perimeter point.
		function move(o, pin)
		{
			if (pin == null)
			{
				return pin;
			}

			var v = o.v, g = o.g;
			var c = {};

			for (var key in pin)
			{
				c[key] = pin[key];
			}

			c.x = (v.x + pin.x * v.w - g.x) / g.w;
			c.y = (v.y + pin.y * v.h - g.y) / g.h;

			if (pin.perimeter !== false)
			{
				if (o.side == 'S' && pin.y >= 1)
				{
					c.y = 1;
				}
				else if (o.side == 'N' && pin.y <= 0)
				{
					c.y = 0;
				}
				else if (o.side == 'E' && pin.x >= 1)
				{
					c.x = 1;
				}
				else if (o.side == 'W' && pin.x <= 0)
				{
					c.x = 0;
				}
			}

			return c;
		}

		function pins(o, pts)
		{
			if (pts == null)
			{
				return pts;
			}

			var res = [];

			for (var q = 0; q < pts.length; q++)
			{
				res.push(move(o, pts[q]));
			}

			return res;
		}

		// One pin at the middle of each side of the shape, the label side's at
		// the label's far edge: where a floating end meets the shape.
		function floating(o)
		{
			var DIR = AvoidRouting.DIR;
			var v = o.v, g = o.g;
			var cx = (v.x + v.w / 2 - g.x) / g.w;
			var cy = (v.y + v.h / 2 - g.y) / g.h;

			return [{x: cx, y: 0, dir: DIR.up}, {x: 1, y: cy, dir: DIR.right},
				{x: cx, y: 1, dir: DIR.down}, {x: 0, y: cy, dir: DIR.left}];
		}

		function end(o, e, prefix, c)
		{
			var constraint = e[prefix + 'Constraint'];
			var points = e[prefix + 'Points'];
			var sides = e[prefix + 'Sides'];

			if (constraint != null && constraint.dir != null)
			{
				c[prefix + 'Constraint'] = move(o, constraint);
			}
			else if (points != null && points.length > 0)
			{
				c[prefix + 'Points'] = pins(o, points);
			}
			else if (sides == null || sides.length == 0)
			{
				c[prefix + 'Points'] = floating(o);
			}
		}

		var mapped = [];

		for (i = 0; i < edges.length; i++)
		{
			var e = edges[i];
			var so = (e != null) ? grown[e.source] : null;
			var to = (e != null) ? grown[e.target] : null;

			if (so == null && to == null)
			{
				mapped.push(e);
				continue;
			}

			var c = {};

			for (k in e)
			{
				c[k] = e[k];
			}

			if (so != null)
			{
				end(so, e, 'source', c);
			}

			if (to != null)
			{
				end(to, e, 'target', c);
			}

			mapped.push(c);
		}

		return {vertices: out, edges: mapped, any: true};
	};

	/**
	 * The candidate pins of one end on bounds b ({x,y,w,h}), as proportional
	 * {x, y, dir}, by the renderer's precedence: a fixed constraint (just its
	 * anchor) wins over a snap-point set (the shape's declared connection
	 * points, dir defaulting to DIR.all), which wins over a side mask (pins
	 * along every allowed side, maskPinPoints; centred is for connectors in lanes).
	 * Returns null for a floating end (none of the three).
	 */
	AvoidRouting.endPins = function(b, constraint, sides, points, centred)
	{
		if (constraint != null && constraint.dir != null)
		{
			return [constraint];
		}

		var pins = [];
		var i;

		if (points != null && points.length > 0)
		{
			for (i = 0; i < points.length; i++)
			{
				pins.push({x: points[i].x, y: points[i].y,
					dir: (points[i].dir != null) ? points[i].dir : AvoidRouting.DIR.all});
			}

			return pins;
		}

		if (sides != null && sides.length > 0)
		{
			for (i = 0; i < sides.length; i++)
			{
				pins = pins.concat(AvoidRouting.maskPinPoints(sides[i], b, centred));
			}

			return pins;
		}

		return null;
	};

	/**
	 * Length of a route's first (atStart) or last straight run, px: the
	 * lead-out a jetty minimum is checked against. route: the route's points
	 * ({x, y}, endpoints included). Collinear raw points are merged (libavoid
	 * may split a straight lead-out) — the run ends at the first point that
	 * leaves the terminal's row/column. Infinity for a degenerate route, which
	 * checkpoints cannot improve. Shared by computeRoutes' lazy jetty check and
	 * the editor's drag preview, so both enforce the same minimum.
	 */
	AvoidRouting.endSegment = function(route, atStart)
	{
		var n = route.length;

		if (n < 2)
		{
			return Infinity;
		}

		var a = route[atStart ? 0 : n - 1];
		var b = route[atStart ? 1 : n - 2];
		var horizontal = Math.abs(b.x - a.x) >= Math.abs(b.y - a.y);
		var len = 0;

		for (var k = atStart ? 1 : n - 2; k >= 0 && k < n; k += atStart ? 1 : -1)
		{
			var p = route[k];

			if (Math.abs(horizontal ? p.y - a.y : p.x - a.x) > 0.5)
			{
				break;
			}

			len = Math.abs(horizontal ? p.x - a.x : p.y - a.y);
		}

		return len;
	};

	/**
	 * True when a route is libavoid's NO-ROUTE fallback instead of a route.
	 * When the search finds no path, libavoid returns the straight segment
	 * between the connector's two end vertices; for a pinned end that vertex
	 * is the pin class's dummy at the shape CENTRE, not a pin. A real
	 * orthogonal route is axis-aligned and starts/ends ON one of a pinned
	 * end's pins. pts: the route's absolute points. sourcePins/targetPins:
	 * the pinned ends' absolute pin positions ({x, y}), null for a floating
	 * or dangling end — whose fallback is only recognisable when diagonal.
	 * sourceCentre/targetCentre (optional): the centres of the pinned ends'
	 * shapes. With them, an end off its pins is still a route unless it is at
	 * the centre: in lanes (the edgeSpacing of computeRoutes) libavoid moves
	 * the ends of nudged segments along the side they attach to, off the
	 * pins it was given.
	 */
	AvoidRouting.isFallbackRoute = function(pts, sourcePins, targetPins, sourceCentre, targetCentre)
	{
		if (pts == null || pts.length != 2)
		{
			return false;
		}

		function onPin(p, pins, centre)
		{
			if (pins == null)
			{
				return true;
			}

			for (var i = 0; i < pins.length; i++)
			{
				if (Math.abs(p.x - pins[i].x) < 0.5 && Math.abs(p.y - pins[i].y) < 0.5)
				{
					return true;
				}
			}

			return centre != null && (Math.abs(p.x - centre.x) >= 0.5 ||
				Math.abs(p.y - centre.y) >= 0.5);
		}

		return (Math.abs(pts[0].x - pts[1].x) >= 0.5 && Math.abs(pts[0].y - pts[1].y) >= 0.5) ||
			!onPin(pts[0], sourcePins, sourceCentre) || !onPin(pts[1], targetPins, targetCentre);
	};

	/**
	 * The waypoints that keep a straight route in its lane (the edgeSpacing of
	 * computeRoutes), or null. The read-back of a route keeps only its inner
	 * bends, so a straight route has none, and the editor draws it on the line
	 * between its ends again: on top of the others that libavoid had nudged it
	 * away from. A straight route (pts, absolute) that is not on that line,
	 * the line of either anchor (sourceAnchor/targetAnchor: the points the
	 * ends route from, the centre of a floating end), keeps two waypoints on
	 * it, at a third and two thirds of the gap between the shapes
	 * (sourceBounds/targetBounds, {x, y, w, h}, optional) or of the route where
	 * they have none. Two, as orthogonalEdgeStyle turns at each waypoint
	 * (mxEdgeStyle.SegmentConnector): after one waypoint it would run across
	 * to the centre of the target, after two it runs on along the lane.
	 */
	AvoidRouting.laneWaypoints = function(pts, sourceAnchor, targetAnchor, sourceBounds, targetBounds)
	{
		if (pts == null || pts.length < 2 || sourceAnchor == null || targetAnchor == null)
		{
			return null;
		}

		var first = pts[0];
		var last = pts[pts.length - 1];
		var vertical = true;
		var horizontal = true;

		for (var i = 1; i < pts.length; i++)
		{
			vertical = vertical && Math.abs(pts[i].x - first.x) < 0.5;
			horizontal = horizontal && Math.abs(pts[i].y - first.y) < 0.5;
		}

		// From and to along the route, in the gap between the shapes where
		// there is one
		function thirds(from, to, sourceLow, sourceHigh, targetLow, targetHigh)
		{
			if (sourceLow != null && targetLow != null)
			{
				if (from < to && sourceHigh < targetLow)
				{
					from = sourceHigh;
					to = targetLow;
				}
				else if (from > to && targetHigh < sourceLow)
				{
					from = sourceLow;
					to = targetHigh;
				}
			}

			return [Math.round(from + (to - from) / 3), Math.round(from + 2 * (to - from) / 3)];
		}

		var sb = sourceBounds;
		var tb = targetBounds;
		var t;

		if (vertical && !horizontal && (Math.abs(first.x - sourceAnchor.x) >= 0.5 ||
			Math.abs(first.x - targetAnchor.x) >= 0.5))
		{
			t = (sb != null && tb != null) ? thirds(first.y, last.y, sb.y, sb.y + sb.h, tb.y, tb.y + tb.h) :
				thirds(first.y, last.y);

			return [{x: Math.round(first.x), y: t[0]}, {x: Math.round(first.x), y: t[1]}];
		}
		else if (horizontal && !vertical && (Math.abs(first.y - sourceAnchor.y) >= 0.5 ||
			Math.abs(first.y - targetAnchor.y) >= 0.5))
		{
			t = (sb != null && tb != null) ? thirds(first.x, last.x, sb.x, sb.x + sb.w, tb.x, tb.x + tb.w) :
				thirds(first.x, last.x);

			return [{x: t[0], y: Math.round(first.y)}, {x: t[1], y: Math.round(first.y)}];
		}

		return null;
	};

	/**
	 * The straight line of a route (pts, absolute) as {vertical, at, low,
	 * high}, or null where it bends. Points within 0.5 px are on one line.
	 */
	AvoidRouting.straightLine = function(pts)
	{
		if (pts == null || pts.length < 2)
		{
			return null;
		}

		var first = pts[0];
		var vertical = true;
		var horizontal = true;
		var minX = first.x, maxX = first.x, minY = first.y, maxY = first.y;

		for (var i = 1; i < pts.length; i++)
		{
			vertical = vertical && Math.abs(pts[i].x - first.x) < 0.5;
			horizontal = horizontal && Math.abs(pts[i].y - first.y) < 0.5;
			minX = Math.min(minX, pts[i].x);
			maxX = Math.max(maxX, pts[i].x);
			minY = Math.min(minY, pts[i].y);
			maxY = Math.max(maxY, pts[i].y);
		}

		if (vertical == horizontal)
		{
			return null;
		}

		return (vertical) ? {vertical: true, at: first.x, low: minY, high: maxY} :
			{vertical: false, at: first.y, low: minX, high: maxX};
	};

	/**
	 * True if the line between the anchors of a straight route (pts, absolute;
	 * the line of either anchor, as laneWaypoints has it) is one of the taken
	 * lines (straightLine) along a part of the route: the editor would draw
	 * the route on top of it. An approximation: lines less than 1 px apart
	 * are the same, as their strokes overlap, and the part is the span of
	 * the route libavoid gave, not of the line the editor draws.
	 */
	AvoidRouting.isLineTaken = function(taken, pts, sourceAnchor, targetAnchor)
	{
		var line = AvoidRouting.straightLine(pts);

		if (line == null || taken == null || sourceAnchor == null || targetAnchor == null)
		{
			return false;
		}

		var a = (line.vertical) ? [sourceAnchor.x, targetAnchor.x] : [sourceAnchor.y, targetAnchor.y];

		for (var i = 0; i < taken.length; i++)
		{
			var t = taken[i];

			if (t.vertical == line.vertical && t.low < line.high && line.low < t.high &&
				(Math.abs(t.at - a[0]) < 1 || Math.abs(t.at - a[1]) < 1))
			{
				return true;
			}
		}

		return false;
	};

	/**
	 * Initial distance in px between the ends of the routed edges and the
	 * border of the region whose obstacles computeRoutes registers. Doubled
	 * each time a route comes too close to the border.
	 */
	AvoidRouting.regionMargin = 100;

	/**
	 * Largest clearance in px that computeRoutes uses (as the Spacing of an
	 * edge in the editor). A connector without a route is retried at half the
	 * clearance down to 2px, so a crafted clearance (eg. 1e300) would retry
	 * about 1000 times.
	 */
	AvoidRouting.maxShapeBufferDistance = 999;

	/**
	 * The lane of a connector of a bundle by its age: the index from the right
	 * (seen along the bundle; the left on the screen where it runs down) of
	 * the connector with the given age (0 is the oldest) among count lanes.
	 * The driver, 22 December 2026: the lanes lie on both sides of the line of
	 * a single connector, with an odd number the oldest one lies on it, with
	 * an even number none, and the younger ones lie in turn on either side of
	 * the older ones. A new connector, the youngest, takes the outermost lane,
	 * so the others keep their sides and move by half a lane. Without an older
	 * one all younger ones change their sides.
	 */
	AvoidRouting.laneIndex = function(age, count)
	{
		return Math.floor(count / 2) + ((age % 2 == 1) ? -(age + 1) / 2 : age / 2);
	};

	/**
	 * Returns the given edges (from the youngest to the oldest) with those in
	 * lanes (inLane(edge)) that run against the oldest one in lanes between
	 * the same two ends turned round (source* and target* swapped), and sets
	 * their ids in turned. libavoid orders the lanes of connectors with the
	 * same direction only, and at the sides of a mask those of the other
	 * direction end at other pins, so that the lanes were not even.
	 */
	AvoidRouting.alignLanes = function(edges, inLane, turned)
	{
		var starts = Object.create(null);
		var out = edges.slice();

		for (var i = edges.length - 1; i >= 0; i--)
		{
			var e = edges[i];

			if (e == null || !inLane(e))
			{
				continue;
			}

			var ends = [AvoidRouting.endKey(e.source, e.sourcePoint),
				AvoidRouting.endKey(e.target, e.targetPoint)];
			var key = JSON.stringify(ends.slice().sort());

			if (starts[key] == null)
			{
				starts[key] = ends[0];
			}
			else if (starts[key] != ends[0])
			{
				var copy = {};

				for (var prop in e)
				{
					copy[(prop.indexOf('source') == 0) ? 'target' + prop.substring(6) :
						((prop.indexOf('target') == 0) ? 'source' + prop.substring(6) : prop)] = e[prop];
				}

				turned[e.id] = true;
				out[i] = copy;
			}
		}

		return out;
	};

	/**
	 * A string for the bundle of an edge (after alignLanes): edges between the
	 * same two ends that can attach at the same points there, all others being
	 * apart by themselves. A fixed end counts as a floating one, as both can
	 * lead to the same line.
	 */
	AvoidRouting.bundleKey = function(e)
	{
		function pins(constraint, points, sides)
		{
			return (constraint != null) ? null : ((points != null && points.length > 0) ? points : sides);
		}

		return JSON.stringify([AvoidRouting.endKey(e.source, e.sourcePoint),
			AvoidRouting.endKey(e.target, e.targetPoint),
			pins(e.sourceConstraint, e.sourcePoints, e.sourceSides),
			pins(e.targetConstraint, e.targetPoints, e.targetSides)]);
	};

	/**
	 * The bundles (bundleKey) of the given edges with 2 to maxRetriedLanes of
	 * them, as arrays. Edges from a shape to itself are left out.
	 */
	AvoidRouting.edgeBundles = function(edges)
	{
		var bundles = Object.create(null);

		edges.forEach(function(e)
		{
			if (e.source == null || e.source !== e.target)
			{
				var key = AvoidRouting.bundleKey(e);

				bundles[key] = bundles[key] || [];
				bundles[key].push(e);
			}
		});

		return Object.keys(bundles).map(function(key) { return bundles[key]; }).filter(function(bundle)
		{
			return bundle.length > 1 && bundle.length <= AvoidRouting.maxRetriedLanes;
		});
	};

	/**
	 * A string for the end of a connector: its shape, or its free point.
	 */
	AvoidRouting.endKey = function(id, point)
	{
		return (id != null) ? 'shape ' + id : ((point != null) ? 'point ' + point.x + ' ' + point.y : '');
	};

	/**
	 * The parts of a route (pts, absolute) as {turns, corners, right}: turns
	 * has the direction of each part between two corners (N, S, E or W),
	 * corners its ends and bends, and right says how far right the route lies,
	 * seen along it, as the sum over its parts, so that of two routes side by
	 * side the right one has the larger number. Steps shorter than 0.5 px do
	 * not count, nor do the first part at a free start and the last one at a
	 * free end (freeStart, freeEnd) for turns and right: they only lead from a
	 * lane to the point, from either side of it. Null for a route without
	 * parts or with a part that is not orthogonal.
	 */
	AvoidRouting.routeTurns = function(pts, freeStart, freeEnd)
	{
		var turns = '';
		var corners = [];
		var rights = [];

		for (var i = 1; pts != null && i < pts.length; i++)
		{
			var dx = pts[i].x - pts[i - 1].x;
			var dy = pts[i].y - pts[i - 1].y;

			if (Math.abs(dx) >= 0.5 && Math.abs(dy) >= 0.5)
			{
				return null;
			}

			var turn = (Math.abs(dy) >= 0.5) ? ((dy > 0) ? 'S' : 'N') : ((Math.abs(dx) >= 0.5) ?
				((dx > 0) ? 'E' : 'W') : '');

			if (turn != '' && turn != turns.charAt(turns.length - 1))
			{
				turns += turn;
				corners.push(pts[i - 1]);
				rights.push((turn == 'S') ? -pts[i].x : ((turn == 'N') ? pts[i].x :
					((turn == 'E') ? pts[i].y : -pts[i].y)));
			}
		}

		if (turns == '')
		{
			return null;
		}

		corners.push(pts[pts.length - 1]);

		// Of two parts between two free points only the shorter one is left out
		var skipStart = freeStart && turns.length > 1;
		var skipEnd = freeEnd && turns.length > 1;

		if (skipStart && skipEnd && turns.length == 2)
		{
			skipStart = AvoidRouting.endSegment(corners, true) < AvoidRouting.endSegment(corners, false);
			skipEnd = !skipStart;
		}

		// The lane on the line of the point has no such part: an empty one, so
		// that the corners of the lanes of a bundle go together
		if (freeStart && !skipStart)
		{
			corners.unshift(corners[0]);
		}

		if (freeEnd && !skipEnd)
		{
			corners.push(corners[corners.length - 1]);
		}

		var from = (skipStart) ? 1 : 0;
		var to = turns.length - ((skipEnd) ? 1 : 0);

		return {turns: turns.substring(from, to), corners: corners,
			right: rights.slice(from, to).reduce(function(a, b) { return a + b; }, 0)};
	};

	/**
	 * The bundles of the given connectors in lanes of one solve, which are in
	 * the order from the youngest to the oldest and aligned by alignLanes, as
	 * {pts, conn} (their route and the entry of solveWith). Each bundle is an
	 * array of {lane, turns, corners, right} (see routeTurns) from the oldest
	 * to the youngest.
	 *
	 * A bundle are the connectors between the same two ends whose routes have
	 * the same turns and end on the same line (a floating end and a fixed one
	 * in the middle of its side do) or at the same pins (the sides of a mask,
	 * the points of snapToPoint). Without the lanes they would lie on top of
	 * each other, so each can have the lane of each other one.
	 */
	AvoidRouting.laneBundles = function(lanes)
	{
		var bundles = Object.create(null);

		// The line that an end routes from, across the direction of its part
		function line(pins, constraint, anchor, turn)
		{
			return (pins != null && constraint == null) ? pins :
				Math.round(10 * ((turn == 'N' || turn == 'S') ? anchor.x : anchor.y));
		}

		for (var i = lanes.length - 1; i >= 0; i--)
		{
			var c = lanes[i].conn;
			var e = c.edge;
			var route = AvoidRouting.routeTurns(lanes[i].pts, e.source == null, e.target == null);

			if (route != null)
			{
				var turns = route.turns;
				var key = JSON.stringify([AvoidRouting.endKey(e.source, e.sourcePoint),
					AvoidRouting.endKey(e.target, e.targetPoint), turns,
					line(c.sourcePins, e.sourceConstraint, c.sourceAnchor, turns.charAt(0)),
					line(c.targetPins, e.targetConstraint, c.targetAnchor, turns.charAt(turns.length - 1))]);

				if (bundles[key] == null)
				{
					bundles[key] = [];
				}

				bundles[key].push({lane: lanes[i], turns: turns, corners: route.corners, right: route.right});
			}
		}

		return Object.keys(bundles).map(function(key) { return bundles[key]; });
	};

	/**
	 * The rule for the sides of masks: the connectors in lanes (as for
	 * laneBundles) of a bundle (bundleKey) whose fixed ends are at the same
	 * points share the sides at which the route of the oldest one leaves and
	 * enters. Returns {sides, split}: sides has {source, target} by the id of
	 * the edge (the given ones for an end without a mask), split is set by the
	 * id of those whose bundle did not take the same sides by itself. Null if
	 * all bundles did. Connectors that are alone are left out, and so are those
	 * in ownSides (by id).
	 */
	AvoidRouting.bundleSides = function(lanes, ownSides)
	{
		var bundles = Object.create(null);
		var result = {sides: Object.create(null), split: Object.create(null)};
		var any = false;

		function side(sides, constraint, points, turn)
		{
			return (sides == null || constraint != null || (points != null && points.length > 0)) ?
				sides : [turn];
		}

		for (var i = lanes.length - 1; i >= 0; i--)
		{
			var e = lanes[i].conn.edge;
			var route = ((e.sourceSides != null || e.targetSides != null) && ownSides[e.id] == null) ?
				AvoidRouting.routeTurns(lanes[i].pts, e.source == null, e.target == null) : null;

			if (route != null)
			{
				var turns = route.turns;
				var key = AvoidRouting.bundleKey(e) + JSON.stringify([e.sourceConstraint, e.targetConstraint]);

				bundles[key] = bundles[key] || [];
				bundles[key].push({id: e.id, sides: {
					source: side(e.sourceSides, e.sourceConstraint, e.sourcePoints, turns.charAt(0)),
					target: side(e.targetSides, e.targetConstraint, e.targetPoints,
						{N: 'S', S: 'N', E: 'W', W: 'E'}[turns.charAt(turns.length - 1)])}});
			}
		}

		Object.keys(bundles).forEach(function(key)
		{
			var bundle = bundles[key];
			var shared = bundle[0].sides;
			var split = bundle.some(function(item)
			{
				return JSON.stringify(item.sides) != JSON.stringify(shared);
			});

			if (bundle.length > 1)
			{
				bundle.forEach(function(item)
				{
					result.sides[item.id] = shared;

					if (split)
					{
						result.split[item.id] = true;
						any = true;
					}
				});
			}
		});

		return (any) ? result : null;
	};

	/**
	 * Smallest distance in px to which fitLanes moves the lanes of a bundle
	 * closer together.
	 */
	AvoidRouting.minLaneSpacing = 5;

	/**
	 * How often computeRoutes solves the bundles whose lanes libavoid left on
	 * top of each other again: first with minRetrySpacing, then, only for those
	 * with room there, from the largest distance down to it.
	 */
	AvoidRouting.maxLaneRetries = 4;

	/**
	 * Largest number of lanes in a bundle that is solved again (maxLaneRetries).
	 * More have no room at most shapes, and the time of a solve of parallel
	 * connectors grows with about the cube of their number: 200 took 40 s.
	 */
	AvoidRouting.maxRetriedLanes = 40;

	/**
	 * Smallest distance in px of the retries (maxLaneRetries): five lanes have
	 * room at the 30 px high row of a table.
	 */
	AvoidRouting.minRetrySpacing = 3;

	/**
	 * The lanes of the given bundle (laneBundles) of a solve with the given
	 * distance as {near, corners}. near is true if no two neighbours are
	 * further apart than the distance (rounded by libavoid, 1 px), so that no
	 * lane of another connector and no shape should lie between them (an
	 * approximation). corners has the corners of each lane: those of libavoid,
	 * or where near lanes that lie in the same order at each corner are uneven
	 * by more than 1 px (at a corner of a shape, or in a channel with other
	 * connectors), evenly between the two outermost ones.
	 */
	AvoidRouting.evenLanes = function(bundle, distance)
	{
		var sorted = bundle.slice().sort(function(a, b) { return a.right - b.right; });
		var first = sorted[0].corners;
		var last = sorted[sorted.length - 1].corners;
		var near = true;
		var ordered = true;
		var uneven = false;

		// The gap to the next lane if all are even
		function step(k, axis)
		{
			return (last[k][axis] - first[k][axis]) / (sorted.length - 1);
		}

		for (var i = 1; i < sorted.length; i++)
		{
			for (var k = 0; k < first.length; k++)
			{
				['x', 'y'].forEach(function(axis)
				{
					var gap = sorted[i].corners[k][axis] - sorted[i - 1].corners[k][axis];

					near = near && Math.abs(gap) <= distance + 1;
					ordered = ordered && (Math.abs(gap) <= 1 || gap * step(k, axis) > 0);
					uneven = uneven || Math.abs(gap - step(k, axis)) > 1;
				});
			}
		}

		return {near: near, corners: bundle.map(function(item)
		{
			var index = sorted.indexOf(item);

			return (!near || !ordered || !uneven) ? item.corners : first.map(function(corner, k)
			{
				return {x: corner.x + index * step(k, 'x'), y: corner.y + index * step(k, 'y')};
			});
		})};
	};

	/**
	 * The box {x1, y1, x2, y2} of the part of a lane from the corner k to the
	 * next one.
	 */
	AvoidRouting.partBox = function(corners, k)
	{
		var from = corners[k];
		var to = corners[k + 1];

		return {x1: Math.min(from.x, to.x), y1: Math.min(from.y, to.y),
			x2: Math.max(from.x, to.x), y2: Math.max(from.y, to.y)};
	};

	/**
	 * The rule for the clearance of a part of a lane that is moved after
	 * libavoid, from the box (partBox) where libavoid put it to the box after:
	 * it comes no closer to a shape than the clearance, or, where libavoid put
	 * this part closer already, no closer than that. A shape that the part
	 * reaches already, such as the one that it ends at, does not count.
	 * Tolerance: 0.5 px, which vanish in the rounding of the waypoints.
	 */
	AvoidRouting.keepsClear = function(before, after, shapes, clearance)
	{
		// The distance of a box to a shape, negative inside
		function gap(box, v)
		{
			return Math.max(v.x - box.x2, box.x1 - v.x - v.w, v.y - box.y2, box.y1 - v.y - v.h);
		}

		return shapes.every(function(v)
		{
			var from = gap(before, v);

			return from <= 0 || gap(after, v) >= Math.min(clearance, from) - 0.5;
		});
	};

	/**
	 * Moves the given lanes (evenLanes) of a bundle (laneBundles) that turn
	 * back at an end (eg. from the bottom of a shape to the bottom of another
	 * one) out from it, where the innermost one is shorter there than the
	 * minimum of its connector, so that all keep their distance. Lanes that do
	 * not turn back have no such side, as the one that is too short at one end
	 * is the longest at the other. They stay where they are if the area that
	 * one of them moves over has no room (see fitLanes).
	 */
	AvoidRouting.moveLanesOut = function(bundle, lanes, room)
	{
		var turns = bundle[0].turns;
		var count = turns.length;
		var last = lanes.corners[0].length - 1;

		if (!lanes.near || count < 3)
		{
			return;
		}

		[true, false].forEach(function(atStart)
		{
			var turn = turns.charAt(atStart ? 0 : count - 1);

			if (turn != {N: 'S', S: 'N', E: 'W', W: 'E'}[turns.charAt(atStart ? 2 : count - 3)])
			{
				return;
			}

			var missing = 0;

			bundle.forEach(function(item, i)
			{
				var c = item.lane.conn;
				var jetty = (atStart) ? ((c.scp != null) ? c.sourceJetty : 0) :
					((c.tcp != null) ? c.targetJetty : 0);

				missing = Math.max(missing, jetty - AvoidRouting.endSegment(lanes.corners[i], atStart));
			});

			// Tolerance as for the checkpoints
			if (missing <= 0.5)
			{
				return;
			}

			// Out from the end: along the first part, against the last one
			var axis = (turn == 'E' || turn == 'W') ? 'x' : 'y';
			var by = ((turn == 'E' || turn == 'S') == atStart) ? missing : -missing;
			var k = (atStart) ? 1 : last - 2;

			// The outermost lane is not always the longest one
			if (lanes.corners.every(function(corners, i)
				{
					var area = AvoidRouting.partBox(corners, k);
					area[axis + ((by > 0) ? '2' : '1')] += by;

					return room.isClear(AvoidRouting.partBox(bundle[i].corners, k), area) &&
						room.isFree(area, axis == 'y', bundle);
				}))
			{
				lanes.corners = lanes.corners.map(function(corners)
				{
					return corners.map(function(corner, i)
					{
						var moved = {x: corner.x, y: corner.y};

						if (i == k || i == k + 1)
						{
							moved[axis] += by;
						}

						return moved;
					});
				});
			}
		});
	};

	/**
	 * The routes (corners) of the lanes of the given bundle (laneBundles) of a
	 * solve with the given distance of the lanes, or null where the line in the
	 * middle of them is itself shorter at an end than the minimum of a
	 * connector (sourceJetty, targetJetty). Where only the outer lanes are
	 * shorter, all lanes are moved out from the end (moveLanesOut) or
	 * evenly closer to the middle, so that they stay on both sides of it: a
	 * checkpoint (see solveWith) would put the lane that is too short on the
	 * other side of all others. Null also where they would have to move closer
	 * but are not near each other (evenLanes) or would come too close to a
	 * shape. Lanes that only evenLanes brought too close to a shape stay as
	 * libavoid put them. An approximation: they are not moved closer than
	 * minLaneSpacing, so that where even that has no room the minimum is not
	 * kept, but the clearance is.
	 *
	 * room has the obstacles of the solve: isClear(before, after) is
	 * keepsClear for its shapes and its clearance, and isFree(box, horizontal,
	 * bundle) is true if no connector that is not in the bundle runs along the
	 * box.
	 */
	AvoidRouting.fitLanes = function(bundle, distance, room)
	{
		var count = bundle.length;
		var lanes = AvoidRouting.evenLanes(bundle, distance);

		// Each lane is compared with the one that libavoid gave to its connector
		function isClear(corners)
		{
			return bundle.every(function(item, i)
			{
				return item.corners.every(function(corner, k)
				{
					return k == 0 || room.isClear(AvoidRouting.partBox(item.corners, k - 1),
						AvoidRouting.partBox(corners[i], k - 1));
				});
			});
		}

		if (!isClear(lanes.corners))
		{
			lanes.corners = bundle.map(function(item) { return item.corners; });
		}

		AvoidRouting.moveLanesOut(bundle, lanes, room);

		var middle = lanes.corners[0].map(function(corner, i)
		{
			var x = 0;
			var y = 0;

			lanes.corners.forEach(function(corners)
			{
				x += corners[i].x / count;
				y += corners[i].y / count;
			});

			return {x: x, y: y};
		});
		var factor = 1;

		for (var k = 0; k < 2; k++)
		{
			var atStart = k == 0;
			var length = AvoidRouting.endSegment(middle, atStart);
			var jetty = 0;
			var missing = 0;

			bundle.forEach(function(item, i)
			{
				var c = item.lane.conn;

				jetty = Math.max(jetty, (atStart) ? ((c.scp != null) ? c.sourceJetty : 0) :
					((c.tcp != null) ? c.targetJetty : 0));
				missing = Math.max(missing, length - AvoidRouting.endSegment(lanes.corners[i], atStart));
			});

			// Tolerance as for the checkpoints
			if (length < jetty - 0.5)
			{
				return null;
			}

			if (count > 1 && length - missing < jetty - 0.5)
			{
				factor = Math.min(factor, Math.max((length - jetty) / missing,
					AvoidRouting.minLaneSpacing * (count - 1) / (2 * missing)));
			}
		}

		if (factor >= 1)
		{
			return lanes.corners;
		}

		var closer = lanes.corners.map(function(corners)
		{
			return corners.map(function(corner, i)
			{
				return {x: middle[i].x + factor * (corner.x - middle[i].x),
					y: middle[i].y + factor * (corner.y - middle[i].y)};
			});
		});

		return (lanes.near && isClear(closer)) ? closer : null;
	};

	/**
	 * Gives the lanes of each bundle (laneBundles) to its connectors by their
	 * age (laneIndex): changes the pts of the given lanes. The lines drawn
	 * stay as libavoid put them, with the same crossings (but evenly apart, and
	 * closer together or further out where fitLanes needs it, see room there).
	 * Lanes of connectors with other ends keep the order of libavoid,
	 * which follows from where they turn off, and so does a bundle without room
	 * for the first and last parts whose connectors have different minimums, if
	 * the order by age made more of them too short.
	 */
	AvoidRouting.orderLanes = function(lanes, distance, room)
	{
		// By how much the first and last part are too short
		function missing(item, pts)
		{
			var c = item.lane.conn;

			return ((c.scp != null) ? Math.max(0, c.sourceJetty - AvoidRouting.endSegment(pts, true)) : 0) +
				((c.tcp != null) ? Math.max(0, c.targetJetty - AvoidRouting.endSegment(pts, false)) : 0);
		}

		AvoidRouting.laneBundles(lanes).forEach(function(bundle)
		{
			if (bundle.length < 2)
			{
				return;
			}

			var routes = AvoidRouting.fitLanes(bundle, distance, room);
			var sorted = bundle.map(function(item, i)
			{
				return {right: item.right, pts: (routes != null) ? routes[i] : item.corners};
			}).sort(function(a, b)
			{
				return b.right - a.right;
			});

			var given = bundle.map(function(item, age)
			{
				return sorted[AvoidRouting.laneIndex(age, bundle.length)].pts;
			});
			var more = 0;

			bundle.forEach(function(item, age)
			{
				more += missing(item, given[age]) - missing(item, item.corners);
			});

			// Tolerance as for the checkpoints
			if (routes != null || more <= 0.5)
			{
				bundle.forEach(function(item, age)
				{
					item.lane.pts = given[age];
				});
			}
		});
	};

	/**
	 * The parts of the final route (pts, absolute with both ends) of an edge in
	 * a lane for lanesOnTop: boxes (partBox) with the point that a part leads
	 * to, if its end is a fixed or a free point.
	 */
	AvoidRouting.laneParts = function(e, pts)
	{
		var route = AvoidRouting.routeTurns(pts, e.source == null, e.target == null);
		var corners = (route != null) ? route.corners : [];

		return corners.slice(1).map(function(corner, k)
		{
			var box = AvoidRouting.partBox(corners, k);

			box.from = (k == 0 && (e.source == null || e.sourceConstraint != null)) ? corners[0] : null;
			box.to = (k == corners.length - 2 && (e.target == null || e.targetConstraint != null)) ? corner : null;

			return box;
		});
	};

	/**
	 * The rule for lanes on top of each other: returns those of the given edges
	 * of which a part runs along a part of another one of the given others (which
	 * may have the edges too), closer than the given distance and for more than
	 * 1 px, whatever turns their routes have. parts has the laneParts by the id
	 * of the edge; edges without them are left out. Two parts that lead to the
	 * same point do not count, as they cannot be apart.
	 */
	AvoidRouting.lanesOnTop = function(edges, others, parts, distance)
	{
		function isSame(p, q)
		{
			return p != null && q != null && Math.abs(p.x - q.x) < 1 && Math.abs(p.y - q.y) < 1;
		}

		function isOnTop(a, b)
		{
			// What they share, negative for a gap. Only parts in the same
			// direction share more than 1 px along it
			var width = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
			var height = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);

			return ((width > 1 && height > -distance) || (height > 1 && width > -distance)) &&
				!isSame(a.from, b.from) && !isSame(a.from, b.to) && !isSame(a.to, b.from) && !isSame(a.to, b.to);
		}

		// The box around all parts of an edge: most pairs of a large diagram are
		// apart as a whole
		function bounds(e)
		{
			return (parts[e.id] != null && parts[e.id].length > 0) ? parts[e.id].reduce(function(box, part)
			{
				return {x1: Math.min(box.x1, part.x1), y1: Math.min(box.y1, part.y1),
					x2: Math.max(box.x2, part.x2), y2: Math.max(box.y2, part.y2)};
			}) : null;
		}

		var boxes = others.map(bounds);

		return edges.filter(function(e)
		{
			var own = bounds(e);

			return own != null && others.some(function(other, i)
			{
				var box = boxes[i];

				return box != null && other.id !== e.id &&
					box.x1 < own.x2 + distance && box.x2 > own.x1 - distance &&
					box.y1 < own.y2 + distance && box.y2 > own.y1 - distance &&
					parts[e.id].some(function(a)
					{
						return parts[other.id].some(function(b) { return isOnTop(a, b); });
					});
			});
		});
	};

	/**
	 * Largest distance in px between the lanes of computeRoutes (its
	 * edgeSpacing, the libavoidEdgeSpacing of an edge in the editor).
	 */
	AvoidRouting.maxEdgeSpacing = 999;

	/**
	 * The distance of lanes for the given edge spacing (of computeRoutes or of
	 * an edge descriptor): a positive finite number, at most maxEdgeSpacing,
	 * or null for none (anything else, also a string).
	 */
	AvoidRouting.laneSpacing = function(value)
	{
		return (typeof value === 'number' && isFinite(value) && value > 0) ?
			Math.min(value, AvoidRouting.maxEdgeSpacing) : null;
	};

	/**
	 * Largest number of connectors that a solve centers in the free space
	 * before it nudges them apart (libavoid's
	 * performUnifyingNudgingPreprocessingStep). The time of that step grows
	 * with about the fourth power of the connectors that compete for the same
	 * channels: 99 connectors of one shape or 10 x 10 shapes that are all
	 * connected took minutes, without it about a second. Above this number,
	 * routes have the same bends and are nudged apart, but run closer to the
	 * shapes than in the middle of the free space.
	 */
	AvoidRouting.maxUnifyingEdges = 50;

	/**
	 * Largest absolute value in px of the coordinates and sizes of the shapes
	 * and free ends that computeRoutes uses. Numbers that are not finite or so
	 * large that they are no longer exact (eg. -1e308) can keep libavoid busy
	 * forever or abort the module.
	 */
	AvoidRouting.maxCoordinate = 1e9;

	/**
	 * Returns true if the given box ({x, y, w, h}) or point ({x, y}) can be
	 * routed (see maxCoordinate).
	 */
	AvoidRouting.isInRange = function(b)
	{
		var max = AvoidRouting.maxCoordinate;

		return Math.abs(b.x) <= max && Math.abs(b.y) <= max &&
			(b.w == null || Math.abs(b.w) <= max) &&
			(b.h == null || Math.abs(b.h) <= max);
	};

	/**
	 * Returns true if the given pin ({x, y}) has finite coordinates. A fixed
	 * connection point or snap anchor at NaN keeps libavoid busy forever,
	 * and one turned by a rotation that is not finite aborts the module.
	 */
	AvoidRouting.isFinitePin = function(p)
	{
		return p != null && isFinite(p.x) && isFinite(p.y);
	};

	/**
	 * The edges without their fixed connection points and snap anchors that
	 * are not finite (isFinitePin): an end without a finite fixed point
	 * floats, and a snap set keeps its finite anchors. Returns edges if all
	 * pins are finite, else a new array with copies of the changed edges.
	 */
	AvoidRouting.withFinitePins = function(edges)
	{
		var out = null;

		function finite(pts)
		{
			return (pts == null) ? pts : pts.filter(function(p)
			{
				return AvoidRouting.isFinitePin(p);
			});
		}

		for (var i = 0; i < edges.length; i++)
		{
			var e = edges[i];
			var c = e;

			if (e != null)
			{
				var sc = AvoidRouting.isFinitePin(e.sourceConstraint) ? e.sourceConstraint : null;
				var tc = AvoidRouting.isFinitePin(e.targetConstraint) ? e.targetConstraint : null;
				var sp = finite(e.sourcePoints);
				var tp = finite(e.targetPoints);

				if (sc != e.sourceConstraint || tc != e.targetConstraint ||
					(sp != null && sp.length != e.sourcePoints.length) ||
					(tp != null && tp.length != e.targetPoints.length))
				{
					c = {};

					for (var k in e)
					{
						c[k] = e[k];
					}

					c.sourceConstraint = sc;
					c.targetConstraint = tc;
					c.sourcePoints = sp;
					c.targetPoints = tp;
				}
			}

			if (c != e && out == null)
			{
				out = edges.slice(0, i);
			}

			if (out != null)
			{
				out.push(c);
			}
		}

		return (out != null) ? out : edges;
	};

	/**
	 * The given region ({x, y, x2, y2}, null for none) extended by the box
	 * b ({x, y, w, h}) or the point b ({x, y}). Returns region when b is null.
	 */
	AvoidRouting.addToRegion = function(region, b)
	{
		if (b == null)
		{
			return region;
		}

		var x2 = b.x + ((b.w > 0) ? b.w : 0);
		var y2 = b.y + ((b.h > 0) ? b.h : 0);

		return (region == null) ? {x: b.x, y: b.y, x2: x2, y2: y2} :
			{x: Math.min(region.x, b.x), y: Math.min(region.y, b.y),
			x2: Math.max(region.x2, x2), y2: Math.max(region.y2, y2)};
	};

	/**
	 * The given region grown by margin on all sides, or null if the grown
	 * region contains the given extent of all obstacles (no region needed).
	 */
	AvoidRouting.growRegion = function(region, margin, extent)
	{
		if (region == null || extent == null)
		{
			return null;
		}

		region = {x: region.x - margin, y: region.y - margin,
			x2: region.x2 + margin, y2: region.y2 + margin};

		return (region.x <= extent.x && region.y <= extent.y &&
			region.x2 >= extent.x2 && region.y2 >= extent.y2) ? null : region;
	};

	/**
	 * The obstacles ({x, y, w, h}) that intersect the given region.
	 */
	AvoidRouting.obstaclesIn = function(obstacles, region)
	{
		var result = [];

		for (var i = 0; i < obstacles.length; i++)
		{
			var v = obstacles[i];

			if (v != null && v.x <= region.x2 && v.x + v.w >= region.x &&
				v.y <= region.y2 && v.y + v.h >= region.y)
			{
				result.push(v);
			}
		}

		return result;
	};

	/**
	 * True if all points of the given routes keep the given clearance from the
	 * border of the region, ie. the routes keep the clearance from all
	 * obstacles outside of the region.
	 */
	AvoidRouting.routesInside = function(routes, region, clearance)
	{
		for (var i = 0; i < routes.length; i++)
		{
			for (var k = 0; k < routes[i].length; k++)
			{
				var p = routes[i][k];

				if (p.x < region.x + clearance || p.x > region.x2 - clearance ||
					p.y < region.y + clearance || p.y > region.y2 - clearance)
				{
					return false;
				}
			}
		}

		return true;
	};

	/**
	 * Compute obstacle-avoiding orthogonal routes for a set of edges.
	 *
	 * @param {object} Avoid - the libavoid instance (AvoidLib.getInstance()).
	 * @param {Array<{id:string,x:number,y:number,w:number,h:number,frame?}>} vertices
	 *        Obstacles, in ABSOLUTE coordinates: the UNROTATED bounds, with
	 *        the shape's transform as frame (shapeFrame of its style) — the
	 *        obstacle is then its rotated box and its ends' constraints and
	 *        snap points, given in the shape's own frame, are mapped to where
	 *        it draws them (toWorldFrame). Shapes enclosing a terminal of a
	 *        routed edge are dropped (filterEnclosing). label = the box of a
	 *        label outside the shape, {side, x, y, w, h}: see
	 *        withOutsideLabels.
	 * @param {Array<{id,source,target,sourcePoint?,targetPoint?,
	 *        sourceConstraint?,targetConstraint?,
	 *        sourcePoints?,targetPoints?,sourceSides?,targetSides?,
	 *        sourceJetty?,targetJetty?,edgeSpacing?,order?}>} edges
	 *        Edges referencing vertex ids. edgeSpacing puts the edge in a lane
	 *        (see opts.edgeSpacing); order (a number, lower is older) gives
	 *        its place among them (laneIndex). An end may instead be a DANGLING free
	 *        point — sourcePoint/targetPoint {x,y} in absolute coords, used when
	 *        that terminal has no vertex (an unconnected endpoint): it routes to
	 *        a plain Point ConnEnd (no shape, no direction), matching the
	 *        drag-preview, and takes no constraint/pin/mask/jetty. An edge is
	 *        skipped when an end is neither a vertex nor a free point, and
	 *        when it is a SELF-LOOP (source === target) — loops keep the
	 *        caller's own loop styling and waypoints.
	 *        *Constraint = {x,y,dir} (constraintForPoint): a
	 *        fixed connection point routed via a directed ShapeConnectionPin;
	 *        absent => the endpoint floats at the shape centre. *Points = an
	 *        array of {x,y,dir} candidate anchors (draw.io's snapToPoint —
	 *        the shape's declared connection points): non-exclusive directed
	 *        pins at each candidate under one pin class, libavoid picks the
	 *        anchor that routes best; beaten by a *Constraint on the same end
	 *        (an explicit anchor wins) and beats a *Sides mask (the renderer's
	 *        snapToPoint branch runs before mask enforcement). *Sides = an
	 *        array of allowed attach sides ('N'/'S'/'E'/'W', the legacy
	 *        mxGraph portConstraint masks): non-exclusive pins spread along
	 *        the allowed sides under one pin class, libavoid picks side and
	 *        position. *Jetty = the minimum length of the first/last
	 *        segment in px (draw.io's jettySize), enforced for ends with a
	 *        *Constraint by a routing checkpoint at the stub tip — requested
	 *        lazily, only for edges whose natural route falls short of the
	 *        minimum; snapped and masked ends behave like floating ones here
	 *        (their first bend naturally sits ~shapeBufferDistance out).
	 *        Ends with the same candidate pins on one shape share them.
	 * @param {{shapeBufferDistance?:number,idealNudgingDistance?:number,
	 *        nudgeShapeSegments?:boolean,edgeSpacing?:number}} [opts]
	 *        Defaults: 16 / 14 / false / none. nudgeShapeSegments nudges apart the
	 *        segments that attach to a shape, so that ends sharing a pin
	 *        (a side midpoint) don't share their first segment; always on when
	 *        a vertex has an outside label. A connector libavoid finds no route for is
	 *        retried alone at half the buffer, down to 2px. The buffer is at
	 *        most maxShapeBufferDistance, and a buffer that is not a finite
	 *        number uses the default. edgeSpacing (a positive finite number, at
	 *        most maxEdgeSpacing; anything else is none, see laneSpacing) puts
	 *        all connectors in LANES, the edgeSpacing of an edge descriptor only
	 *        that one: segments of different connectors that would lie on top
	 *        of each other are nudged apart by that distance (the largest of the
	 *        solve; it replaces idealNudgingDistance, turns nudgeShapeSegments
	 *        on and orders the connectors from the youngest to the oldest, by
	 *        order, then id, also those without lanes in the same solve).
	 *        libavoid spreads the lanes of a shared segment evenly on both sides
	 *        of the line they share: two lie half the distance off it, the middle
	 *        one of three on it. Of connectors between the same two ends, in
	 *        either direction, the oldest gets the middle lane (with an even
	 *        number one of the two next to the line) and the younger ones the
	 *        lanes in turn on both sides of it, see orderLanes. A straight route
	 *        of a connector in a lane
	 *        that libavoid nudged off the line between its ends keeps its lane
	 *        as two waypoints (laneWaypoints). Without lanes in the solve the
	 *        routes are as before.
	 * @returns {Object<string, Array<{x:number,y:number}>>} edge id -> interior
	 *        bend points (ABSOLUTE, collinear-filtered). The first/last route
	 *        points (endpoints) are dropped — a floating endpoint connects at
	 *        the shape side midpoint, which is where a floating
	 *        orthogonalEdgeStyle endpoint lands anyway. An edge with a
	 *        straight (bend-free) route maps to [] (in lanes: unless it is off
	 *        the line between its ends); an edge libavoid found no
	 *        route for even on retry has NO entry, like a skipped one.
	 */
	AvoidRouting.computeRoutes = function(Avoid, vertices, edges, opts)
	{
		var out = Object.create(null);

		if (Avoid == null || vertices == null || edges == null)
		{
			return out;
		}

		var buffer = (opts && opts.shapeBufferDistance != null) ? opts.shapeBufferDistance : 16;
		var nudge = (opts && opts.idealNudgingDistance != null) ? opts.idealNudgingDistance : 14;

		// Lanes: the edge spacing of the solve (opts) or of its connectors (the
		// edge descriptors) is the distance of the nudging, the largest one if
		// they differ. Numbers only, so that a value that is not a positive
		// finite number routes as before
		var allLanes = AvoidRouting.laneSpacing(opts != null ? opts.edgeSpacing : null);
		var laneIds = Object.create(null);
		var lanes = allLanes != null;
		var laneNudge = (allLanes != null) ? allLanes : 0;

		// The connectors in lanes that are solved from their target to their
		// source (alignLanes), by id
		var turned = Object.create(null);

		function inLanes(e)
		{
			return allLanes != null || laneIds[e.id] === true;
		}

		for (var li = 0; li < edges.length; li++)
		{
			var ls = (edges[li] != null) ? AvoidRouting.laneSpacing(edges[li].edgeSpacing) : null;

			if (ls != null)
			{
				laneIds[edges[li].id] = true;
				laneNudge = Math.max(laneNudge, ls);
				lanes = true;
			}
		}

		if (lanes)
		{
			nudge = laneNudge;

			// From the youngest to the oldest (order, then id; without an order
			// the oldest), so that the lanes do not depend on the order in
			// which the connectors are given: orderLanes gives the lanes of a
			// bundle by this age, and libavoid breaks ties between others by
			// the order in the solve
			var age = function(e)
			{
				return (e != null && typeof e.order === 'number' && isFinite(e.order)) ? e.order : -Infinity;
			};

			edges = edges.slice().sort(function(a, b)
			{
				var d = age(b) - age(a);

				if (d < 0 || d > 0)
				{
					return d;
				}

				var ia = (a != null) ? String(a.id) : '';
				var ib = (b != null) ? String(b.id) : '';

				return (ia < ib) ? 1 : ((ia > ib) ? -1 : 0);
			});
			edges = AvoidRouting.alignLanes(edges, inLanes, turned);
		}

		// Half of an infinite clearance is infinite, so the retry of the
		// connectors without a route below would never end
		if (!isFinite(buffer))
		{
			buffer = 16;
		}
		else if (buffer > AvoidRouting.maxShapeBufferDistance)
		{
			buffer = AvoidRouting.maxShapeBufferDistance;
		}

		// Shapes out of range are no obstacles, and edges that end at them or
		// at a free point out of range have no route (see solveWith)
		vertices = vertices.filter(function(v)
		{
			return v == null || AvoidRouting.isInRange(v);
		});
		edges = edges.filter(function(e)
		{
			return e == null || ((e.sourcePoint == null || AvoidRouting.isInRange(e.sourcePoint)) &&
				(e.targetPoint == null || AvoidRouting.isInRange(e.targetPoint)));
		});

		// Outside labels: route around the shape and its label, and end on the
		// label side at the label's far edge.
		var labels = AvoidRouting.withOutsideLabels(vertices, edges);
		vertices = labels.vertices;
		edges = labels.edges;

		// Opt-in, so that routes without outside labels stay as they are:
		// nudge apart the segments that attach to a shape, so that ends
		// sharing a pin don't share their first segment.
		// Lanes nudge the segments of floating ends too, which libavoid treats
		// as attached to the shape.
		var nudgeShapeSegments = labels.any || lanes || (opts != null && opts.nudgeShapeSegments === true);

		// Rotated, turned and flipped shapes: route around the box they are
		// drawn in, from the connection points where they are drawn.
		var world = AvoidRouting.toWorldFrame(vertices, edges);
		vertices = world.vertices;
		edges = AvoidRouting.withFinitePins(world.edges);

		// Containers the terminals live in are not obstacles (also feeds the
		// jettyStub checks below, so stubs inside a container are preserved).
		vertices = AvoidRouting.filterEnclosing(vertices, edges);

		function collinear(a, b, c)
		{
			// Zero cross product (1px tolerance) => b lies on segment a..c (redundant).
			return Math.abs((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y)) < 1;
		}

		// A connector's display route as plain {x, y} points, freeing exactly
		// what the binding hands over: displayRoute() and PolyLine.at() are
		// UNOWNED references in draw.io's own binding (drawio-libavoid: the
		// editor, the mcp app server) — deleting one destroys the route in
		// place — and a fresh OWNED copy per call in the upstream libavoid-js
		// build (the mcp tool server). Two calls alias one object only for
		// references (isAliasOf), probed once per call. A leaked copy is not
		// just memory: libavoid breaks ties between equal coordinates by
		// object address, so it moved the next solve's allocations and a
		// long-lived module routed identical input differently.
		var ownedRoutes = null;
		var ownedPoints = null;

		function owned(first, second)
		{
			if (first.isAliasOf(second))
			{
				return false;
			}

			second.delete();

			return true;
		}

		function readRoute(conn)
		{
			var route = conn.displayRoute();
			var n = route.size();
			var pts = [];

			if (ownedRoutes == null)
			{
				ownedRoutes = owned(route, conn.displayRoute());
			}

			for (var k = 0; k < n; k++)
			{
				var p = route.at(k);

				if (ownedPoints == null)
				{
					ownedPoints = owned(p, route.at(k));
				}

				pts.push({x: p.x, y: p.y});

				if (ownedPoints)
				{
					p.delete();
				}
			}

			if (ownedRoutes)
			{
				route.delete();
			}

			return pts;
		}

		// Proportional pins on bounds b as absolute {x, y} (null stays null).
		function absolutePins(b, pins)
		{
			if (pins == null)
			{
				return null;
			}

			var abs = [];

			for (var k = 0; k < pins.length; k++)
			{
				abs.push({x: b.x + pins[k].x * b.w, y: b.y + pins[k].y * b.h});
			}

			return abs;
		}

		// Endpoint anchor: the free point for a dangling end, else the fixed
		// connection point, else the shape centre — the point the ConnEnd routes
		// from.
		function anchor(b, constraint, freePoint)
		{
			if (b == null)
			{
				return freePoint;
			}

			return (constraint != null) ?
				{x: b.x + constraint.x * b.w, y: b.y + constraint.y * b.h} :
				{x: b.x + b.w / 2, y: b.y + b.h / 2};
		}

		// One libavoid solve of batch at the given clearance and distance of the
		// nudging around the given obstacles. Returns {routes, points, parts,
		// failed}: the routed edges' bends by edge id, every route's points
		// (endpoints included), those in lanes as laneParts by edge id, and the
		// edges libavoid found NO route for (isFallbackRoute), in batch order.
		// pass is the one of routeAll; sides are those that the masks of
		// connectors are limited to (bundleSides), null for the first solve of a
		// batch.
		function solveWith(batch, clearance, distance, obstacles, pass, sides)
		{
			var result = {routes: Object.create(null), points: [], parts: Object.create(null), failed: []};
			var bounds = Object.create(null);
			var shapes = [];
			var routable = [];
			var i;

			for (i = 0; i < obstacles.length; i++)
			{
				var v = obstacles[i];

				if (v != null && v.id != null && v.w > 0 && v.h > 0)
				{
					bounds[v.id] = v;
					shapes.push(v);
				}
			}

			for (i = 0; i < batch.length; i++)
			{
				var e = batch[i];

				// An end is either a known vertex or a dangling free point
				// (e.sourcePoint / e.targetPoint, absolute coords) for an
				// unconnected endpoint. Self-loops are out of scope: obstacle
				// avoidance between identical endpoints is meaningless and the
				// orthogonal router degenerates to a buffer-sized hook beside the
				// shape. Skipping leaves the caller's loop styling and waypoints
				// untouched (an edge with no route entry is never written), e.g.
				// draw.io's inner-loop-waypoint self-loops.
				if (e != null && (bounds[e.source] != null || e.sourcePoint != null) &&
					(bounds[e.target] != null || e.targetPoint != null) &&
					(e.source == null || e.source !== e.target))
				{
					routable.push(e);
				}
			}

			// No router without connectors: a ShapeRef only queues its ShapeAdd,
			// it becomes one of the obstacles that ~Router deletes in
			// processTransaction, so a router deleted before a transaction
			// leaked every shape with its vertices and pins (eg. a batch whose
			// terminals are all on edges). The leak moved the next solves'
			// allocations, and libavoid breaks ties by address.
			if (routable.length === 0)
			{
				return result;
			}

			var router = new Avoid.Router(Avoid.RouterFlag.OrthogonalRouting.value);

			try { router.setRoutingParameter(Avoid.RoutingParameter.shapeBufferDistance, clearance); } catch (e) {}
			try { router.setRoutingParameter(Avoid.RoutingParameter.idealNudgingDistance, distance); } catch (e) {}

			if (routable.length > AvoidRouting.maxUnifyingEdges)
			{
				try { router.setRoutingOption(Avoid.RoutingOption.performUnifyingNudgingPreprocessingStep, false); } catch (e) {}
			}

			if (nudgeShapeSegments)
			{
				try { router.setRoutingOption(Avoid.RoutingOption.nudgeOrthogonalSegmentsConnectedToShapes, true); } catch (e) {}
				try { router.setRoutingOption(Avoid.RoutingOption.penaliseOrthogonalSharedPathsAtConnEnds, true); } catch (e) {}
			}

			var shapeRefs = Object.create(null);
			var pinClasses = Object.create(null);
			var pinPoints = Object.create(null);
			var pinClass = 0;

			for (i = 0; i < shapes.length; i++)
			{
				v = shapes[i];

				// Point/Rectangle are embind value wrappers that COPY into the
				// ShapeRef and are NOT freed by router.delete(); free the temporaries.
				var rp1 = new Avoid.Point(v.x, v.y);
				var rp2 = new Avoid.Point(v.x + v.w, v.y + v.h);
				var rect = new Avoid.Rectangle(rp1, rp2);
				shapeRefs[v.id] = new Avoid.ShapeRef(router, rect);
				rect.delete();
				rp1.delete();
				rp2.delete();
			}

			// ONE pin class per distinct candidate set on a shape, with
			// non-exclusive pins, shared by every end that attaches there.
			// Two pins at the SAME point in different classes break libavoid's
			// orthogonal visibility sweep, which assumes no two breakpoints
			// coincide (an assert in orthogonal.cpp, compiled out in release
			// builds): the connector registered second got no route at all —
			// every fan-out/fan-in on one fixed connection point, snap-point
			// set or side mask. The key is order-free; the pins are registered
			// in the first end's order. With lanes, a pin at the point of
			// another class (the middle of a side as a fixed point and in a
			// mask) is moved into the shape by pinShift, which keeps its line.
			function pinClassFor(vid, pins)
			{
				var parts = [];

				for (var k = 0; k < pins.length; k++)
				{
					parts.push(pins[k].x + ',' + pins[k].y + ',' + pins[k].dir);
				}

				var key = vid + '\n' + parts.sort().join(' ');

				if (pinClasses[key] == null)
				{
					pinClasses[key] = ++pinClass;

					for (k = 0; k < pins.length; k++)
					{
						// Registers itself with the ShapeRef (freed with the
						// router); the wrapper is only kept to make it shareable.
						var at = (lanes) ? AvoidRouting.freePin(pins[k], bounds[vid],
							pinPoints[vid] = pinPoints[vid] || []) : pins[k];
						var pin = new Avoid.ShapeConnectionPin(shapeRefs[vid], pinClass,
							at.x, at.y, true, 0, pins[k].dir);
						pin.setExclusive(false);
					}
				}

				return pinClasses[key];
			}

			// An endpoint is FLOATING (ConnEnd at the shape centre) unless it
			// has candidate pins (endPins): a fixed connection point — a
			// directed pin makes the route leave/enter the anchor
			// perpendicular to the shape edge instead of cutting through it —
			// a snap-point set (draw.io's snapToPoint: the shape's declared
			// connection points) or a side MASK (the legacy mxGraph
			// portConstraint vocabulary). A set's pins share one class, so
			// libavoid picks the anchor (side and position) that routes best;
			// ends sharing a class share its pins and nudging separates their
			// corridors, like the render-time router spreading floating
			// attaches.
			function makeEnd(vid, b, pins, freePoint)
			{
				// Dangling end: no vertex bounds, just a free point (the edge's
				// unconnected endpoint). Route to a plain Point ConnEnd — no shape,
				// no direction — exactly as the warm-session drag preview does, so a
				// committed edge with an unconnected end matches its live preview.
				if (b == null)
				{
					var dp = new Avoid.Point(freePoint.x, freePoint.y);
					var dce = new Avoid.ConnEnd(dp);
					dp.delete();
					return dce;
				}

				if (pins != null && shapeRefs[vid] != null)
				{
					return new Avoid.ConnEnd(shapeRefs[vid], pinClassFor(vid, pins));
				}

				// Free the temporary centre Point (copied into the ConnEnd); the
				// ConnEnd itself is freed by the ConnRef caller below.
				var cp = new Avoid.Point(b.x + b.w / 2, b.y + b.h / 2);
				var ce = new Avoid.ConnEnd(cp);
				cp.delete();

				return ce;
			}

			// Wrap a stub tip as a routing checkpoint. Checkpoint copies the Point
			// and the vector copies the Checkpoint — free both embind wrappers.
			function addCheckpoint(vec, p)
			{
				if (p != null)
				{
					var pt = new Avoid.Point(p.x, p.y);
					var cp = new Avoid.Checkpoint(pt);
					vec.push_back(cp);
					cp.delete();
					pt.delete();
				}
			}

			var conns = [];

			for (i = 0; i < routable.length; i++)
			{
				e = routable[i];
				var sb = bounds[e.source];
				var tb = bounds[e.target];
				var only = (sides != null) ? sides[e.id] : null;
				var sPins = (sb != null) ? AvoidRouting.endPins(sb, e.sourceConstraint,
					(only != null) ? only.source : e.sourceSides, e.sourcePoints, inLanes(e)) : null;
				var tPins = (tb != null) ? AvoidRouting.endPins(tb, e.targetConstraint,
					(only != null) ? only.target : e.targetSides, e.targetPoints, inLanes(e)) : null;

				// ConnRef copies the ConnEnds, so free them after construction
				// (they are not owned by the router).
				var se = makeEnd(e.source, sb, sPins, e.sourcePoint);
				var de = makeEnd(e.target, tb, tPins, e.targetPoint);
				var conn = new Avoid.ConnRef(router, se, de);
				se.delete();
				de.delete();

				// Jetty stubs: force the route through a checkpoint jetty px
				// outward of each constrained anchor, so the first/last segment is
				// at least that long. Capped per end to the clearance the terminal
				// pair's gap allows along the stub's axis (cappedJetty). Skipped
				// for ends where there is nothing to enforce (jettyStub), and for
				// the whole edge when the anchors are closer than the summed
				// stubs — the same too-short guard as mxEdgeStyle.OrthConnector —
				// so a short edge isn't forced to double back through its
				// checkpoints. The stubs are computed here but requested LAZILY
				// after the first solve (see below).
				var sourceJetty = AvoidRouting.cappedJetty(e.sourceJetty, e.sourceConstraint, sb, tb);
				var targetJetty = AvoidRouting.cappedJetty(e.targetJetty, e.targetConstraint, tb, sb);
				var sa = anchor(sb, e.sourceConstraint, e.sourcePoint);
				var ta = anchor(tb, e.targetConstraint, e.targetPoint);

				// A pinned anchor buried inside ANOTHER obstacle (a shape dragged
				// over the terminal) puts the whole route into libavoid's escape /
				// degenerate mode: checkpoints on such a route are unreachable and
				// libavoid warns ("skipping checkpoint") for EVERY end — including
				// tips in perfectly clear space — before discarding them. Skip BOTH
				// stubs for the edge instead (verified against the WASM: same
				// route, no console noise).
				var buried = (e.sourceConstraint != null &&
						AvoidRouting.insideAny(sa.x, sa.y, vertices)) ||
					(e.targetConstraint != null &&
						AvoidRouting.insideAny(ta.x, ta.y, vertices));

				var scp = buried ? null :
					AvoidRouting.jettyStub(e.sourceConstraint, sourceJetty, sb, vertices, clearance);
				var tcp = buried ? null :
					AvoidRouting.jettyStub(e.targetConstraint, targetJetty, tb, vertices, clearance);

				if (scp != null || tcp != null)
				{
					var dx = ta.x - sa.x;
					var dy = ta.y - sa.y;
					var total = ((scp != null) ? sourceJetty : 0) +
						((tcp != null) ? targetJetty : 0);

					if (dx * dx + dy * dy < total * total)
					{
						scp = null;
						tcp = null;
					}
				}

				conns.push({edge: e, conn: conn, scp: scp, tcp: tcp,
					sourceJetty: sourceJetty, targetJetty: targetJetty,
					sourcePins: absolutePins(sb, sPins),
					targetPins: absolutePins(tb, tPins),
					sourceEnd: [e.source, sb, sPins, e.sourcePoint],
					sourceAnchor: sa, targetAnchor: ta,
					sourceCentre: lanes ? anchor(sb, null, e.sourcePoint) : null,
					targetCentre: lanes ? anchor(tb, null, e.targetPoint) : null});
			}

			router.processTransaction();

			// The connectors that libavoid found a route for, with their route
			// (and the others in failed, where given)
			function readRoutes(failed)
			{
				var read = [];

				for (var i = 0; i < conns.length; i++)
				{
					var pts = readRoute(conns[i].conn);

					if (!AvoidRouting.isFallbackRoute(pts, conns[i].sourcePins, conns[i].targetPins,
						conns[i].sourceCentre, conns[i].targetCentre))
					{
						read.push({conn: conns[i], pts: pts, inLane: inLanes(conns[i].edge)});
					}
					else if (failed != null)
					{
						failed.push(conns[i].edge);
					}
				}

				return read;
			}

			function onlyLanes(read)
			{
				return read.filter(function(r) { return r.inLane; });
			}

			// The room of fitLanes among the given routes. No part of a connector
			// that is not in the bundle runs along a free box closer than
			// minLaneSpacing; connectors that cross it cross the lanes anyway.
			function roomIn(read)
			{
				return {isClear: function(before, after)
				{
					return AvoidRouting.keepsClear(before, after, shapes, clearance);
				}, isFree: function(box, horizontal, bundle)
				{
					var gap = AvoidRouting.minLaneSpacing;

					return read.every(function(r)
					{
						return bundle.some(function(item) { return item.lane == r; }) ||
							r.pts.every(function(p, i)
							{
								var q = r.pts[Math.max(0, i - 1)];

								return Math.abs(p[horizontal ? 'y' : 'x'] - q[horizontal ? 'y' : 'x']) >= 0.5 ||
									Math.max(p.x, q.x) <= box.x1 - gap || Math.min(p.x, q.x) >= box.x2 + gap ||
									Math.max(p.y, q.y) <= box.y1 - gap || Math.min(p.y, q.y) >= box.y2 + gap;
							});
					});
				}};
			}

			// Of two ways of the same length libavoid takes either one for each
			// connector. A bundle whose connectors took different sides of their
			// masks is solved again with the sides of the oldest one. The pass
			// takes a note of it, whichever solve it is (the first one, one at a
			// smaller clearance or a smaller distance), as computeRoutes gives
			// them their own sides back where that leaves them no room
			if (lanes && sides == null)
			{
				var shared = AvoidRouting.bundleSides(onlyLanes(readRoutes()), pass.ownSides);

				if (shared != null)
				{
					router.delete();

					for (var id in shared.split)
					{
						pass.limited[id] = true;
					}

					return solveWith(batch, clearance, distance, obstacles, pass, shared.sides);
				}
			}

			// LAZY jetty enforcement: the first solve runs WITHOUT the stub
			// checkpoints; they are requested only for edges whose natural route
			// violates a jetty minimum, and the transaction re-processed once. A
			// checkpoint is a hard point the route must touch: when libavoid
			// TURNS at one instead of crossing it mid-segment, the adjacent bend
			// is pinned at the stub tip and nudging cannot center the segment in
			// its channel — lopsided lead-outs (e.g. 30/10 on one edge next to a
			// centered 20/20 twin) on routes that met the minimum for free.
			// Enforcing lazily keeps the nudged, evenly distributed route
			// wherever it already satisfies the jetty, and falls back to the
			// checkpointed solve only where it does not. A connector without a
			// route gets no checkpoints: they cannot give it one, only
			// "skipping checkpoint" warnings.
			// Lanes are spread around the line of a single connector, so only
			// that line decides for them: fitLanes makes room for the ends.
			var dirty = false;
			var stubs = conns.filter(function(c) { return c.scp != null || c.tcp != null; });

			if (lanes && stubs.length > 0)
			{
				var first = readRoutes();

				AvoidRouting.laneBundles(onlyLanes(first)).forEach(function(bundle)
				{
					if (bundle.length > 1 && AvoidRouting.fitLanes(bundle, nudge, roomIn(first)) != null)
					{
						bundle.forEach(function(item) { item.lane.conn.fits = true; });
					}
				});
			}

			for (i = 0; i < stubs.length; i++)
			{
				var c = stubs[i];

				if (c.fits)
				{
					continue;
				}

				// 0.5px tolerance: sub-pixel misses vanish in the output rounding
				// and do not warrant pinning the route to the checkpoints.
				var r0 = readRoute(c.conn);

				if (!AvoidRouting.isFallbackRoute(r0, c.sourcePins, c.targetPins, c.sourceCentre, c.targetCentre) &&
					((c.scp != null && AvoidRouting.endSegment(r0, true) < c.sourceJetty - 0.5) ||
					(c.tcp != null && AvoidRouting.endSegment(r0, false) < c.targetJetty - 0.5)))
				{
					// In route order (source first); setRoutingCheckpoints copies
					// the vector, so free the wrapper.
					var cps = new Avoid.CheckpointVector();
					addCheckpoint(cps, c.scp);
					addCheckpoint(cps, c.tcp);
					c.conn.setRoutingCheckpoints(cps);
					cps.delete();

					// Queues the reroute: see the setRoutingCheckpoints gotcha
					// in the header
					var se2 = makeEnd.apply(null, c.sourceEnd);
					c.conn.setSourceEndpoint(se2);
					se2.delete();
					dirty = true;
				}
			}

			if (dirty)
			{
				router.processTransaction();
			}

			// Connectors in lanes keep the lane of a straight route. The others
			// in the same solve keep the line between their ends, unless a
			// connector in a lane is drawn on that line (taken): libavoid gives
			// the middle one of three the line between the centres, and the two
			// next to it would be drawn on top of it
			var read = readRoutes(result.failed);
			var taken = [];

			// The lanes of each bundle by the age of its connectors
			AvoidRouting.orderLanes(onlyLanes(read), nudge, roomIn(read));

			for (i = 0; i < read.length; i++)
			{
				var pts = read[i].pts;
				var conn2 = read[i].conn;
				var inLane = read[i].inLane;
				var wps = [];

				for (var k = 1; k < pts.length - 1; k++)
				{
					if (collinear(pts[k - 1], pts[k], pts[k + 1]))
					{
						continue;
					}

					wps.push({x: Math.round(pts[k].x), y: Math.round(pts[k].y)});
				}

				var lane = (lanes && wps.length == 0) ? AvoidRouting.laneWaypoints(pts,
					conn2.sourceAnchor, conn2.targetAnchor, bounds[conn2.edge.source],
					bounds[conn2.edge.target]) : null;

				if (inLane && lane != null)
				{
					wps = lane;
					lane = null;
				}
				else if (inLane && wps.length == 0)
				{
					var line = AvoidRouting.straightLine(pts);

					if (line != null)
					{
						taken.push(line);
					}
				}

				read[i].wps = wps;
				read[i].lane = lane;
			}

			for (i = 0; i < read.length; i++)
			{
				var r = read[i];

				if (r.lane != null && AvoidRouting.isLineTaken(taken, r.pts,
					r.conn.sourceAnchor, r.conn.targetAnchor))
				{
					r.wps = r.lane;
				}

				result.routes[r.conn.edge.id] = r.wps;
				result.points.push(r.pts);

				if (r.inLane)
				{
					result.parts[r.conn.edge.id] = AvoidRouting.laneParts(r.conn.edge, r.pts);
				}
			}

			router.delete();
			return result;
		}

		// Terminal bounds by id for the regions, matching the bounds that
		// solveWith registers, and the extent of all obstacles
		var terminals = Object.create(null);
		var extent = null;

		for (var i = 0; i < vertices.length; i++)
		{
			var v = vertices[i];

			if (v != null)
			{
				extent = AvoidRouting.addToRegion(extent, v);

				if (v.id != null && v.w > 0 && v.h > 0)
				{
					terminals[v.id] = v;
				}
			}
		}

		// One solve of batch at the given clearance and distance in the given
		// pass: the result of solveWith. The obstacles are limited to a region
		// around the batch's ends: the cost of a solve grows with the number
		// of obstacles (~400ms for one edge among 2600 shapes), not with the
		// distance the routes cover. A route that keeps the clearance from
		// the region's border is also valid with all obstacles and, as fewer
		// obstacles never make the best route worse, also a best route with
		// all obstacles. Routes closer to the border are solved again in a
		// larger region. A connector without a route in the region has none
		// with all obstacles either, as more obstacles never open up a route.
		function solve(batch, clearance, distance, pass)
		{
			var margin = AvoidRouting.regionMargin;
			var region = null;

			for (var i = 0; i < batch.length; i++)
			{
				var e = batch[i];

				if (e != null)
				{
					var sb = (e.source != null) ? terminals[e.source] : null;
					var tb = (e.target != null) ? terminals[e.target] : null;
					region = AvoidRouting.addToRegion(region, (sb != null) ? sb : e.sourcePoint);
					region = AvoidRouting.addToRegion(region, (tb != null) ? tb : e.targetPoint);
				}
			}

			region = AvoidRouting.growRegion(region, margin, extent);

			while (true)
			{
				var result = solveWith(batch, clearance, distance, (region != null) ?
					AvoidRouting.obstaclesIn(vertices, region) : vertices, pass);

				if (region == null || AvoidRouting.routesInside(
					result.points, region, clearance))
				{
					return result;
				}

				for (i = 0; i < result.points.length; i++)
				{
					for (var k = 0; k < result.points[i].length; k++)
					{
						region = AvoidRouting.addToRegion(region, result.points[i][k]);
					}
				}

				margin *= 2;
				region = AvoidRouting.growRegion(region, margin, extent);
			}
		}

		// A connector libavoid found NO route for is retried on its own with
		// the clearance halved, down to 2px: typically a pinned end faces a
		// gap narrower than twice the buffer (a label or marker placed a few
		// px from the shape), which the buffered obstacles close. Only the
		// failed connectors are re-solved — the others keep the configured
		// clearance — so a retried route is not nudged against the rest,
		// like the editor's per-buffer buckets. Whatever still fails has no
		// entry: callers leave such an edge as authored instead of writing
		// the fallback's straight line over its waypoints.
		//
		// Then the bundles whose lanes lie on top of each other are solved again
		// (spreadLanes). Returns the pass, by the id of the connectors: routes
		// and parts (as solveWith), clearances (at which each has its route),
		// limited (true for those whose bundle was limited to the sides of its
		// oldest connector in any of the solves) and affected (true for those
		// with a route only at a smaller clearance, or none, or on top of
		// another lane), with the numbers of connectors without a route
		// (missing) and in affected (losses, each connector once). Those in
		// ownSides are never limited.
		function routeAll(ownSides)
		{
			var pass = {ownSides: ownSides, limited: Object.create(null),
				routes: Object.create(null), parts: Object.create(null),
				clearances: Object.create(null), affected: Object.create(null)};
			var failed = edges;
			var clearance = buffer;

			do
			{
				var result = solve(failed, clearance, nudge, pass);

				takeRoutes(pass, result, failed, clearance);
				failed = result.failed;
				failed.forEach(function(e) { pass.affected[e.id] = true; });
				clearance = Math.floor(clearance / 2);
			}
			while (failed.length > 0 && clearance >= 2);

			spreadLanes(pass);

			onTop(inLane, inLane, pass.parts).forEach(function(e) { pass.affected[e.id] = true; });

			pass.missing = failed.length;
			pass.losses = Object.keys(pass.affected).length;

			return pass;
		}

		// Gives the routes of a solve to the given edges of the pass
		function takeRoutes(pass, result, list, clearance)
		{
			list.forEach(function(e)
			{
				if (e != null && result.routes[e.id] != null)
				{
					pass.routes[e.id] = result.routes[e.id];
					pass.parts[e.id] = result.parts[e.id];
					pass.clearances[e.id] = clearance;
				}
			});
		}

		// Those of list that lie on top of one of others with the given parts.
		// Tolerance: the waypoints are rounded to whole pixels, so that lanes
		// less than 1 px apart can be drawn on one line.
		function onTop(list, others, parts)
		{
			return AvoidRouting.lanesOnTop(list, others, parts, 1);
		}

		// The bundles with lanes on top of each other, as libavoid has no room
		// for their distance (eg. three connectors between the 30 px high rows
		// of two tables), are solved again without the other connectors at
		// smaller distances, at the smallest clearance that one of them has its
		// route at. An approximation: they are not nudged against the others.
		// The smallest distance comes first: lanes that have no room even there
		// have none at a larger one, the others take the largest distance with
		// room. A bundle takes the routes of a solve all together, and only
		// where that leaves no more of them on top of any other connector than
		// before: where it does not, a smaller distance is tried.
		function spreadLanes(pass)
		{
			var stuck = Object.create(null);

			// Returns the bundles with room for the distance, with taken only
			// those that also took the routes
			function spread(list, distance, clearance, taken)
			{
				var result = solve(edges.filter(function(e)
				{
					return list.some(function(bundle) { return bundle.indexOf(e) >= 0; });
				}), clearance, distance, pass);

				return list.filter(function(bundle)
				{
					if (bundle.some(function(e) { return result.parts[e.id] == null; }))
					{
						return false;
					}

					var parts = Object.assign(Object.create(null), pass.parts);
					bundle.forEach(function(e) { parts[e.id] = result.parts[e.id]; });

					var better = onTop(bundle, inLane, parts).length <= onTop(bundle, inLane, pass.parts).length;

					if (better)
					{
						takeRoutes(pass, result, bundle, clearance);
					}

					return (better || !taken) && onTop(bundle, bundle, parts).length == 0;
				});
			}

			bundles.forEach(function(bundle)
			{
				if (nudge > AvoidRouting.minRetrySpacing && onTop(bundle, bundle, pass.parts).length > 0)
				{
					var routed = bundle.filter(function(e) { return pass.parts[e.id] != null; });
					var clearance = Math.min.apply(null, routed.map(function(e) { return pass.clearances[e.id]; }));

					stuck[clearance] = stuck[clearance] || [];
					stuck[clearance].push(routed);
				}
			});

			Object.keys(stuck).forEach(function(key)
			{
				var clearance = Number(key);
				var rest = spread(stuck[key], AvoidRouting.minRetrySpacing, clearance, false);

				for (var tries = 1; rest.length > 0 && tries < AvoidRouting.maxLaneRetries; tries++)
				{
					var done = spread(rest, nudge * Math.pow(AvoidRouting.minRetrySpacing / nudge,
						tries / AvoidRouting.maxLaneRetries), clearance, true);

					rest = rest.filter(function(bundle) { return done.indexOf(bundle) < 0; });
				}
			});
		}

		// The connectors in lanes, and their bundles whatever way they take
		var inLane = edges.filter(function(e) { return e != null && inLanes(e); });
		var bundles = AvoidRouting.edgeBundles(inLane);
		var routed = routeAll(Object.create(null));

		// The one place where the sides of the oldest connector are given up:
		// the bundles that were limited to them and have a connector in affected
		// are routed once more, each connector on its own sides. That stays
		// where fewer connectors have no route or, with as many, fewer are
		// affected.
		var ownSides = Object.create(null);

		bundles.forEach(function(bundle)
		{
			if (bundle.some(function(e) { return routed.limited[e.id] && routed.affected[e.id]; }))
			{
				bundle.forEach(function(e) { ownSides[e.id] = true; });
			}
		});

		if (Object.keys(ownSides).length > 0)
		{
			var again = routeAll(ownSides);

			if (again.missing < routed.missing ||
				(again.missing == routed.missing && again.losses < routed.losses))
			{
				routed = again;
			}
		}

		out = routed.routes;

		for (var id in turned)
		{
			if (out[id] != null)
			{
				out[id].reverse();
			}
		}

		return out;
	};

	globalThis.AvoidRouting = AvoidRouting;
})();
