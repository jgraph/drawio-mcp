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
	 * position that route best.
	 */
	AvoidRouting.maskPinPoints = function(side, b)
	{
		var DIR = AvoidRouting.DIR;
		var horizontal = (side == 'N' || side == 'S');
		var len = horizontal ? b.w : b.h;
		var n = Math.max(1, Math.min(9, Math.round(len / 20)));
		var pts = [];

		for (var i = 0; i < n; i++)
		{
			var f = (i + 0.5) / n;

			pts.push((side == 'N') ? {x: f, y: 0, dir: DIR.up} :
				(side == 'S') ? {x: f, y: 1, dir: DIR.down} :
				(side == 'W') ? {x: 0, y: f, dir: DIR.left} :
					{x: 1, y: f, dir: DIR.right});
		}

		return pts;
	};

	/**
	 * How far, in px, freePin moves a pin into its shape: gone when the
	 * waypoints are rounded. Less where the shape is smaller than all the pins
	 * at one point need.
	 */
	AvoidRouting.pinShift = 0.01;

	/**
	 * The point ({x, y}, relative to the bounds b) for the given pin away from
	 * the pins before it at the same point, which taken counts by the point:
	 * moved across the side it is on, so that a straight line from it stays
	 * one. Each is moved further than the last and none reaches the other side,
	 * however small the shape is and however many there are, as libavoid only
	 * takes proportional points from 0 to 1. An approximation: points that
	 * differ by less than 1/1000 px count as one, and a moved pin can only meet
	 * one of another point that is pinShift away.
	 */
	AvoidRouting.freePin = function(pin, b, taken)
	{
		var key = Math.round(pin.x * b.w * 1000) + ',' + Math.round(pin.y * b.h * 1000);
		var count = taken[key] || 0;
		taken[key] = count + 1;

		var dx = (pin.y <= 0 || pin.y >= 1) ? 0 : ((pin.x <= 0.5) ? 1 : -1);
		var dy = (dx != 0) ? 0 : ((pin.y <= 0) ? 1 : -1);
		var room = (dx != 0) ? ((dx > 0) ? 1 - pin.x : pin.x) * b.w :
			((dy > 0) ? 1 - pin.y : pin.y) * b.h;
		var shift = Math.min(count * AvoidRouting.pinShift, room * count / (count + 1));

		return (count == 0) ? pin : {x: pin.x + dx * shift / b.w, y: pin.y + dy * shift / b.h};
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
	 * along every allowed side, maskPinPoints). Returns null for a floating
	 * end (none of the three).
	 */
	AvoidRouting.endPins = function(b, constraint, sides, points)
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
				pins = pins.concat(AvoidRouting.maskPinPoints(sides[i], b));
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

	// Waypoints are whole pixels, the ends of a route need not be
	var tolerance = 0.5;

	function near(a, b)
	{
		return Math.abs(a - b) < tolerance;
	}

	// Without repeated points and those on the way between their neighbours
	function straighten(points)
	{
		var out = [];

		points.forEach(function(p)
		{
			var a = out[out.length - 2];
			var b = out[out.length - 1];

			if (b != null && near(p.x, b.x) && near(p.y, b.y))
			{
				return;
			}

			if (a != null && ((near(a.x, b.x) && near(p.x, b.x) && (b.y - a.y) * (p.y - b.y) > 0) ||
				(near(a.y, b.y) && near(p.y, b.y) && (b.x - a.x) * (p.x - b.x) > 0)))
			{
				out.pop();
			}

			out.push({x: p.x, y: p.y});
		});

		return out;
	}

	// The two ways with one bend from the one anchor to the other, which take the
	// lines of both ends of an edge that the editor draws itself
	function throughGap(anchors)
	{
		var a = anchors[0];
		var b = anchors[1];

		return [[a, {x: b.x, y: a.y}, b], [a, {x: a.x, y: b.y}, b]];
	}

	/**
	 * What a lane that addEndRooms moves keeps free in front of a shape (more
	 * where its route has a larger clearance), the distance to the lanes next
	 * to it, how far beyond its corners a lane still counts as beside
	 * something, and the comparisons one call may take (the lanes not reached
	 * keep their place), so that a crafted diagram cannot make it run long. In
	 * px, the last one a number.
	 */
	AvoidRouting.endRoomClearance = 16;
	AvoidRouting.endRoomSpacing = 14;
	AvoidRouting.endRoomPad = 8;
	AvoidRouting.maxEndRoomWork = 20000000;

	/**
	 * The first or last point of an edge as a line for addEndRooms: the free
	 * point of a dangling end, the fixed connection point, or else straight
	 * across from the waypoint p next to it. Null where p is not beside the
	 * shape.
	 */
	AvoidRouting.endBeside = function(box, constraint, freePoint, p)
	{
		if (box == null)
		{
			return (freePoint != null) ? {x: freePoint.x, y: freePoint.y} : null;
		}

		if (constraint != null)
		{
			var q = {x: box.x + constraint.x * box.w, y: box.y + constraint.y * box.h};

			// Straight out to the first bend: the waypoint next to a connection
			// point is rounded to whole pixels, and nudging moves the end of a
			// connector in lanes along the side
			var DIR = AvoidRouting.DIR;
			var acrossX = (constraint.dir == DIR.right && p.x > q.x + 0.51) ||
				(constraint.dir == DIR.left && p.x < q.x - 0.51);
			var acrossY = (constraint.dir == DIR.down && p.y > q.y + 0.51) ||
				(constraint.dir == DIR.up && p.y < q.y - 0.51);

			return {x: (acrossY || Math.abs(q.x - p.x) <= 0.51) ? p.x : q.x,
				y: (acrossX || Math.abs(q.y - p.y) <= 0.51) ? p.y : q.y};
		}

		// Outside on one axis: that side. The other one may lie on the edge of
		// the shape, as next to a corner (0.51 for the rounded waypoint)
		var besideX = p.x < box.x - 0.51 || p.x > box.x + box.w + 0.51;
		var besideY = p.y < box.y - 0.51 || p.y > box.y + box.h + 0.51;

		if (besideX === besideY)
		{
			besideX = p.x <= box.x || p.x >= box.x + box.w;
			besideY = p.y <= box.y || p.y >= box.y + box.h;
		}

		if (besideX === besideY)
		{
			return null;
		}

		return (besideX) ? {x: (p.x <= box.x) ? box.x : box.x + box.w, y: p.y} :
			{x: p.x, y: (p.y <= box.y) ? box.y : box.y + box.h};
	};

	/**
	 * Gives the arrows room where an edge TURNS BACK at its shape (eg. a loop
	 * back to an earlier step beside a column): the lane beside the shape moves
	 * out until the first and the last segment are as long as sourceRoom and
	 * targetRoom of the edge ask for, whether the end has a fixed connection
	 * point or floats. libavoid itself keeps only the clearance there. A lane
	 * is a segment whose two neighbours leave to the same side, so moving it
	 * to the other side only makes them longer; edges that do not turn back
	 * stay as they are. In a narrow gap the lane stops in the middle, or
	 * endRoomClearance px in front of the next shape. Lanes further out that
	 * turn the same way move along, so that a bundle keeps its spacing, but
	 * not those of an edge with keepRoute; any other line in the way stops it,
	 * as does a shape. A lane at an end with the room 0, or of an edge with 0
	 * at both, stays where it is and stops others. The same rule as
	 * createEndRoom in shared/edge-end-room.js of drawio-mcp. Without an edge
	 * that asks for room, every route stays the very same object.
	 *
	 * parts: one or more solves of computeRoutes (its opts.parts), eg. those of
	 * the clearances of the editor (LibavoidRouting.computeRoutes): the lanes
	 * of all solves move along or stop each other, each among the shapes of its
	 * own solve. vertices, edges: as solved (toWorldFrame). routes: the
	 * waypoints by the id of the edge, replaced where a lane moved. lines: the
	 * points of the routes with both ends, clearances: what each route was
	 * found at, by the id of the edge. edgeSpacing: that of the whole solve.
	 * all: the vertices with the containers around the terminals (before
	 * filterEnclosing), which are no obstacles for the edges, but a lane inside
	 * of one stays inside. skip (optional): the ids of the edges whose routes
	 * are not used, as they are in another part. fixed (optional): the lines of
	 * keepOffLines, which stop a lane too, one of an edge in no lane only where
	 * the route of the moving one is in a lane.
	 */
	AvoidRouting.addEndRooms = function(parts, fixed)
	{
		var pad = AvoidRouting.endRoomPad;
		var spacing = AvoidRouting.endRoomSpacing;
		var work = 0;

		if (!parts.some(function(part)
		{
			return part.edges.some(function(e)
			{
				return e != null && (e.sourceRoom > 0 || e.targetRoom > 0) &&
					(part.skip == null || part.skip[e.id] !== true) &&
					part.routes[e.id] != null && part.routes[e.id].length > 1;
			});
		}))
		{
			return;
		}

		// The lanes of a line by the index of their first point
		function lanesOf(line)
		{
			var pts = line.pts;
			var lanes = Object.create(null);

			for (var k = 1; k < pts.length - 2; k++)
			{
				var a = pts[k];
				var b = pts[k + 1];
				var axis = near(a.x, b.x) ? 'x' : 'y';
				var along = (axis == 'x') ? 'y' : 'x';
				var before = pts[k - 1][axis] - a[axis];
				var after = pts[k + 2][axis] - a[axis];

				if (near(a[axis], b[axis]) && near(pts[k - 1][along], a[along]) &&
					near(pts[k + 2][along], b[along]) && before * after > 0)
				{
					lanes[k] = {line: line, k: k, axis: axis, along: along,
						out: (before > 0) ? -1 : 1,
						lo: Math.min(a[along], b[along]), hi: Math.max(a[along], b[along]),
						fixed: (k == 1 && line.sourceFixed) || (k == pts.length - 3 && line.targetFixed) ||
							(line.sourceFixed && line.targetFixed),
						first: k == 1 && line.hasSource,
						last: k == pts.length - 3 && line.hasTarget};
				}
			}

			return lanes;
		}

		function at(lane)
		{
			return lane.line.pts[lane.k][lane.axis];
		}

		// The shortest first or last segment at a lane, and what is missing
		function lengths(lane)
		{
			var pts = lane.line.pts;
			var first = (lane.first) ? Math.abs(pts[0][lane.axis] - at(lane)) : Infinity;
			var last = (lane.last) ? Math.abs(pts[pts.length - 1][lane.axis] - at(lane)) : Infinity;

			return {shortest: Math.min(first, last), missing: (lane.fixed) ? 0 : Math.max(0,
				(lane.first) ? lane.line.sourceRoom - first : 0,
				(lane.last) ? lane.line.targetRoom - last : 0)};
		}

		// Whether the segments on both sides of a lane start in the shape too
		function holds(b, lane)
		{
			return [lane.line.pts[lane.k - 1], lane.line.pts[lane.k + 2]].every(function(p)
			{
				return p.x >= b.x - tolerance && p.x <= b.x + b.w + tolerance &&
					p.y >= b.y - tolerance && p.y <= b.y + b.h + tolerance;
			});
		}

		// Whether a lane itself lies in the shape
		function contains(b, lane)
		{
			return [lane.line.pts[lane.k], lane.line.pts[lane.k + 1]].every(function(p)
			{
				return p.x >= b.x - tolerance && p.x <= b.x + b.w + tolerance &&
					p.y >= b.y - tolerance && p.y <= b.y + b.h + tolerance;
			});
		}

		// Whether the shapes let a lane move out by d
		function shapesAllow(lane, d)
		{
			var size = (lane.axis == 'x') ? 'w' : 'h';
			var length = (lane.axis == 'x') ? 'h' : 'w';
			var shortest = lengths(lane).shortest;
			var here = at(lane);
			var boxes = lane.line.shapes.boxes;
			var around = lane.line.shapes.around;

			work += boxes.length + around.length;

			function allows(b, held)
			{
				if (b[lane.along] > lane.hi + pad || b[lane.along] + b[length] < lane.lo - pad)
				{
					return true;
				}

				var one = (b[lane.axis] - here) * lane.out;
				var other = (b[lane.axis] + b[size] - here) * lane.out;
				var from = Math.min(one, other);
				var to = Math.max(one, other);

				if (to <= tolerance)
				{
					return true;
				}

				// Across it already: only to get out of it
				if (from < -tolerance && !held)
				{
					return d >= to + pad;
				}

				// The side of the shape ahead, or of the container around the lane
				var gap = (from >= -tolerance) ? from : to;

				return d <= Math.max(gap - lane.line.clearance, (gap - shortest) / 2) + 1e-6;
			}

			return boxes.every(function(b)
			{
				return allows(b, holds(b, lane));
			}) && around.every(function(b)
			{
				return (!holds(b, lane) && !contains(b, lane)) || allows(b, true);
			});
		}

		// The lanes that have to move for one to move out by d, with how far
		// each does. Null where a shape, or a line that cannot move, is in the
		// way.
		function moves(lane, d)
		{
			var plan = [{lane: lane, by: d}];

			for (var i = 0; i < plan.length; i++)
			{
				var step = plan[i];
				var own = step.lane;
				var here = at(own);

				if (work > AvoidRouting.maxEndRoomWork || !shapesAllow(own, step.by))
				{
					return null;
				}

				for (var l = 0; l < lines.length; l++)
				{
					var pts = lines[l].pts;
					// Connectors in lanes keep the distance of their lanes, next to a line
					// that stays the larger one, as keepOffLines left it
					var apart = Math.max(spacing, (lines[l].stays) ? Math.max(own.line.spacing, lines[l].spacing) :
						Math.min(own.line.spacing, lines[l].spacing));

					work += pts.length;

					if (lines[l].aside && own.line.spacing == 0)
					{
						continue;
					}

					for (var k = 0; k + 1 < pts.length; k++)
					{
						if (lines[l] === own.line && Math.abs(k - own.k) <= 1)
						{
							continue;
						}

						var a = pts[k];
						var b = pts[k + 1];
						var one = (a[own.axis] - here) * own.out;
						var other = (b[own.axis] - here) * own.out;
						var from = Math.min(one, other);

						// Beside it, behind it, across it or far enough
						if (Math.max(a[own.along], b[own.along]) < own.lo - pad ||
							Math.min(a[own.along], b[own.along]) > own.hi + pad ||
							from < -tolerance || from >= step.by + apart)
						{
							continue;
						}

						var free = from - Math.min(from, apart);

						if (step.by <= free)
						{
							continue;
						}

						var next = (near(one, other) && !lines[l].keep) ? lines[l].lanes[k] : null;

						if (next == null || next.fixed || next.axis != own.axis || next.out != own.out)
						{
							// It starts here, or lies on top already
							if (from <= tolerance)
							{
								continue;
							}

							return null;
						}

						var by = step.by - free;
						var index = -1;

						work += plan.length;

						for (var q = 0; q < plan.length; q++)
						{
							index = (plan[q].lane === next) ? q : index;
						}

						if (index < 0 || plan[index].by < by - 1e-6)
						{
							// Asked for more than before: looked at again with that
							if (index >= 0)
							{
								plan.splice(index, 1);
								i -= (index < i) ? 1 : 0;
							}

							plan.push({lane: next, by: by});
						}
					}
				}
			}

			return plan;
		}

		// All that moves for a lane to get d, or the most it can get
		function best(lane, d)
		{
			var plan = moves(lane, d);
			var low = 1;
			var high = (plan != null) ? 0 : d - 1;

			while (low <= high)
			{
				var middle = Math.floor((low + high) / 2);
				var tried = moves(lane, middle);

				if (tried != null)
				{
					plan = tried;
					low = middle + 1;
				}
				else
				{
					high = middle - 1;
				}
			}

			return plan;
		}

		var lines = [];

		// The shapes of each part, and its edges in the order of the solve,
		// those of several parts by id as in a solve with lanes
		var list = [];

		parts.forEach(function(part)
		{
			var shapes = {boxes: [], byId: Object.create(null)};

			part.vertices.forEach(function(v)
			{
				if (v != null)
				{
					shapes.boxes.push(v);
					shapes.byId[v.id] = v;
				}
			});

			shapes.around = (part.all || []).filter(function(v)
			{
				return v != null && shapes.byId[v.id] !== v;
			});

			part.edges.forEach(function(e)
			{
				if (e != null && (part.skip == null || part.skip[e.id] !== true))
				{
					list.push({edge: e, part: part, shapes: shapes});
				}
			});
		});

		if (parts.length > 1)
		{
			list.sort(function(a, b)
			{
				var ia = String(a.edge.id);
				var ib = String(b.edge.id);

				return (ia < ib) ? -1 : ((ia > ib) ? 1 : 0);
			});
		}

		list.forEach(function(item)
		{
			var e = item.edge;
			var part = item.part;
			var byId = item.shapes.byId;
			var route = part.routes[e.id];

			if (route == null)
			{
				return;
			}

			var own = Math.max(AvoidRouting.laneSpacing(part.edgeSpacing) || 0,
				AvoidRouting.laneSpacing(e.edgeSpacing) || 0);

			// Without waypoints it has no lane, but is in the way of others
			if (route.length == 0)
			{
				lines.push({pts: straighten(part.lines[e.id]), lanes: Object.create(null), spacing: own});

				return;
			}

			var from = AvoidRouting.endBeside((e.source != null) ? byId[e.source] : null,
				e.sourceConstraint, e.sourcePoint, route[0]);
			var to = AvoidRouting.endBeside((e.target != null) ? byId[e.target] : null,
				e.targetConstraint, e.targetPoint, route[route.length - 1]);
			var line = {id: e.id, route: route.map(function(p) { return {x: p.x, y: p.y}; }),
				pts: straighten(((from != null) ? [from] : []).concat(route, (to != null) ? [to] : [])),
				hasSource: from != null, hasTarget: to != null,
				sourceRoom: (e.sourceRoom > 0 && isFinite(e.sourceRoom)) ? e.sourceRoom : 0,
				targetRoom: (e.targetRoom > 0 && isFinite(e.targetRoom)) ? e.targetRoom : 0,
				sourceFixed: e.sourceRoom === 0, targetFixed: e.targetRoom === 0,
				keep: e.keepRoute === true, shapes: item.shapes, routes: part.routes,
				clearance: Math.max(AvoidRouting.endRoomClearance, part.clearances[e.id]),
				spacing: own};

			line.lanes = lanesOf(line);
			lines.push(line);
		});

		// Moves a lane out by d, in its line and in the waypoints, and with it
		// the ends of the lanes next to it
		function move(lane, d)
		{
			var line = lane.line;
			var pts = line.pts;
			var here = at(lane);

			line.route.forEach(function(p)
			{
				if (near(p[lane.axis], here) && p[lane.along] >= lane.lo - tolerance &&
					p[lane.along] <= lane.hi + tolerance)
				{
					p[lane.axis] += lane.out * d;
				}
			});

			pts[lane.k][lane.axis] += lane.out * d;
			pts[lane.k + 1][lane.axis] += lane.out * d;
			line.moved = true;

			[lane.k - 1, lane.k + 1].forEach(function(k)
			{
				var next = line.lanes[k];

				if (next != null)
				{
					next.lo = Math.min(pts[k][next.along], pts[k + 1][next.along]);
					next.hi = Math.max(pts[k][next.along], pts[k + 1][next.along]);
				}
			});
		}

		(fixed || []).forEach(function(line)
		{
			lines.push({pts: line.pts, lanes: Object.create(null), spacing: line.spacing || 0, stays: true,
				aside: !(line.spacing > 0) && !(line.nudge > 0)});
		});

		lines.forEach(function(line)
		{
			for (var k in line.lanes)
			{
				var missing = lengths(line.lanes[k]).missing;
				var plan = (missing >= tolerance) ? best(line.lanes[k], Math.ceil(missing)) : null;

				(plan || []).forEach(function(step)
				{
					move(step.lane, step.by);
				});
			}
		});

		lines.forEach(function(line)
		{
			if (line.moved)
			{
				line.routes[line.id] = line.route.map(function(p)
				{
					return {x: Math.round(p.x), y: Math.round(p.y)};
				});
			}
		});
	};

	/**
	 * How far keepOffLines moves a segment at most, in lanes, the clearance in
	 * front of a shape and the distance of an end to the corner of its shape
	 * where there is no room for more, in px, and the comparisons that one call
	 * may take (the routes not reached stay as they are), so that a crafted
	 * diagram cannot make it run long.
	 */
	AvoidRouting.maxLineShift = 20;
	AvoidRouting.lineClearance = 8;
	AvoidRouting.lineEnd = 4;
	AvoidRouting.maxLineWork = 20000000;

	/**
	 * The lines of edges whose routes stay as they are, for keepOffLines, as an
	 * array of {pts, spacing, nudge}. vertices and edges are the ones of
	 * computeRoutes, routes the waypoints by the id of the edge. A route without
	 * waypoints is drawn by the editor, straight or with a bend in the gap: it
	 * takes the lines of both ends. nudge (optional) is the distance that edges
	 * which are in no lane keep from the lines.
	 */
	AvoidRouting.linesOf = function(vertices, edges, routes, nudge)
	{
		var labels = AvoidRouting.withOutsideLabels(vertices, edges);
		var world = AvoidRouting.toWorldFrame(labels.vertices, labels.edges);
		var boxes = Object.create(null);
		var result = [];

		world.vertices.forEach(function(v)
		{
			if (v != null)
			{
				boxes[v.id] = v;
			}
		});

		world.edges.forEach(function(e)
		{
			var route = (e != null) ? routes[e.id] : null;

			if (route == null)
			{
				return;
			}

			var pts = AvoidRouting.lineOf((e.source != null) ? boxes[e.source] : null,
				(e.target != null) ? boxes[e.target] : null, e, route).pts;

			// Its shape is no obstacle (eg. without a size) and it has no waypoints
			if (pts.some(function(p) { return p == null; }))
			{
				return;
			}

			((route.length > 0) ? [pts] : throughGap(pts)).forEach(function(path)
			{
				result.push({pts: straighten(path), spacing: AvoidRouting.laneSpacing(e.edgeSpacing), nudge: nudge});
			});
		});

		return result;
	};

	/**
	 * The points of a route with both ends as {pts, first, last}: first and last
	 * are true where the end is known (endBeside). Without waypoints it goes from
	 * the one anchor to the other, the connection points or the centres.
	 */
	AvoidRouting.lineOf = function(source, target, e, route)
	{
		if (route.length == 0)
		{
			var anchors = [[source, e.sourceConstraint, e.sourcePoint], [target, e.targetConstraint, e.targetPoint]].map(function(end)
			{
				return (end[0] == null) ? end[2] : {x: end[0].x + ((end[1] != null) ? end[1].x : 0.5) * end[0].w,
					y: end[0].y + ((end[1] != null) ? end[1].y : 0.5) * end[0].h};
			});

			return {pts: anchors, first: true, last: true};
		}

		var from = AvoidRouting.endBeside(source, e.sourceConstraint, e.sourcePoint, route[0]);
		var to = AvoidRouting.endBeside(target, e.targetConstraint, e.targetPoint, route[route.length - 1]);

		return {pts: ((from != null) ? [from] : []).concat(route, (to != null) ? [to] : []), first: from != null, last: to != null};
	};

	/**
	 * Moves the routes of the parts (as for addEndRooms) beside the lines that
	 * stay where they are (linesOf): a route that was solved without them keeps
	 * the distance of its lane, or of theirs if that is larger, instead of being
	 * drawn on top of them. libavoid cannot do that: it has no connector that
	 * others are nudged away from and that stays itself, so in one solve with new
	 * edges the routes of the existing ones move. Without lines every route stays
	 * the very same object, and so does each one that is far enough from them.
	 *
	 * A segment moves across its direction, all of a route to the left of its
	 * way or all to the right, whatever leaves more distance and crosses less.
	 * The first and the last one slide along the side of their shape, as with the
	 * nudging of libavoid, or stay at a free end. A segment never passes a shape,
	 * keeps its clearance to them (lineClearance where that leaves no room) and
	 * the bends of its route, and moves by maxLineShift lanes at most. Without
	 * room for the distance it takes the largest one there is. The routes that
	 * are far enough stay and are in the way of the others, in the order of
	 * their ids.
	 *
	 * lines: an array of {pts, spacing, nudge}, or a function that returns it for
	 * a box {x, y, w, h}, called once with the one that the routes can reach.
	 * Returns the lines, for addEndRooms.
	 */
	AvoidRouting.keepOffLines = function(parts, lines)
	{
		var spare = AvoidRouting.lineClearance;
		var work = 0;
		var region = null;
		var found = [];

		parts.forEach(function(part)
		{
			var byId = Object.create(null);
			var boxes = part.vertices.filter(function(v) { return v != null; });

			boxes.forEach(function(v)
			{
				byId[v.id] = v;
			});

			var around = (part.all || []).filter(function(v)
			{
				return v != null && byId[v.id] !== v;
			});

			part.edges.forEach(function(e)
			{
				var route = (e != null && (part.skip == null || part.skip[e.id] !== true)) ? part.routes[e.id] : null;

				if (route == null)
				{
					return;
				}

				var source = (e.source != null) ? byId[e.source] : null;
				var target = (e.target != null) ? byId[e.target] : null;
				var line = AvoidRouting.lineOf(source, target, e, route);
				var anchors = AvoidRouting.lineOf(source, target, e, []).pts;

				if (anchors[0] == null || anchors[1] == null)
				{
					return;
				}

				found.push({id: String(e.id), edge: e, part: part, boxes: boxes, around: around, source: source, target: target,
					pts: straighten(line.pts), first: line.first, last: line.last,
					anchors: anchors, clearance: part.clearances[e.id],
					jetties: [jettyOf(e.sourceJetty, e.sourceConstraint, source, target), jettyOf(e.targetJetty, e.targetConstraint, target, source)],
					spacing: Math.max(AvoidRouting.laneSpacing(part.edgeSpacing) || 0, AvoidRouting.laneSpacing(e.edgeSpacing) || 0)});

				line.pts.concat(part.lines[e.id]).forEach(function(p)
				{
					region = AvoidRouting.addToRegion(region, p);
				});
			});
		});

		if (found.length == 0)
		{
			return null;
		}

		if (typeof lines === 'function')
		{
			// The most that a segment moves, and the distance to a line there
			var reach = found.reduce(function(max, line) { return Math.max(max, shiftOf(line)); }, 0) + AvoidRouting.maxEdgeSpacing;
			lines = lines({x: region.x - reach, y: region.y - reach,
				w: region.x2 - region.x + 2 * reach, h: region.y2 - region.y + 2 * reach});
		}

		if (lines == null || lines.length == 0)
		{
			return null;
		}

		// The segments in the way by their axis, the one that all points of a
		// segment have in common
		var taken = {x: [], y: []};

		lines.forEach(function(line)
		{
			take(line.pts, line.spacing || 0, line.nudge || 0);
		});

		var close = [];
		var clear = [];

		found.sort(function(a, b)
		{
			return (a.id < b.id) ? -1 : ((a.id > b.id) ? 1 : 0);
		});

		// Half of the work at most is for finding the ones to move
		found.forEach(function(line)
		{
			((work < AvoidRouting.maxLineWork / 2 && isClose(line)) ? close : clear).push(line);
		});

		clear.forEach(function(line)
		{
			((line.isBent) ? throughGap(line.anchors) : [line.pts]).forEach(function(path)
			{
				take(straighten(path), line.spacing, 0);
			});
		});

		close.forEach(function(line)
		{
			if (work >= AvoidRouting.maxLineWork)
			{
				return;
			}

			var best = rated(line, line.pts, 0);

			// To the left or to the right of its way, from the source and from the
			// target, as a bend can be in the way of the one before it
			[[1, 1], [-1, 1], [1, -1], [-1, -1]].forEach(function(way)
			{
				var other = moved(line, way[0], way[1]);

				if (other.missing < best.missing || (other.missing == best.missing && (other.crossings < best.crossings ||
					(other.crossings == best.crossings && other.shift < best.shift))))
				{
					best = other;
				}
			});

			if (best.shift > 0 || line.isBent)
			{
				line.pts = best.pts;
				store(line);
			}

			take(line.pts, line.spacing, 0);
		});

		return lines;

		function shiftOf(line)
		{
			return AvoidRouting.maxLineShift * Math.max(line.spacing, AvoidRouting.endRoomSpacing);
		}

		// The length that the first segment of a fixed end has at least
		function jettyOf(jetty, constraint, from, to)
		{
			var result = (constraint != null && from != null) ? AvoidRouting.cappedJetty(jetty, constraint, from, to) : 0;

			return (result > 0 && isFinite(result)) ? result : 0;
		}

		function take(pts, spacing, nudge)
		{
			for (var k = 0; k + 1 < pts.length; k++)
			{
				var s = segment(pts, k);

				if (s != null)
				{
					s.spacing = spacing;
					s.nudge = nudge;
					taken[s.axis].push(s);
				}
			}
		}

		// The segment from the point k on, null if it is neither level nor upright
		function segment(pts, k)
		{
			var a = pts[k];
			var b = pts[k + 1];
			var axis = near(a.x, b.x) ? 'x' : (near(a.y, b.y) ? 'y' : null);
			var along = (axis == 'x') ? 'y' : 'x';

			return (axis == null) ? null : {axis: axis, along: along, at: a[axis], k: k, forward: b[along] > a[along],
				lo: Math.min(a[along], b[along]), hi: Math.max(a[along], b[along])};
		}

		// The segments along the one of the line with the distance they ask for
		function beside(line, pts, s)
		{
			var inner = s.k > 0 && s.k < pts.length - 2;
			var result = [];
			var all = taken[s.axis];
			work += all.length;

			for (var i = 0; i < all.length; i++)
			{
				var t = all[i];
				var apart = Math.max(line.spacing, t.spacing) || (inner ? t.nudge : 0);

				if (apart > 0 && Math.min(s.hi, t.hi) - Math.max(s.lo, t.lo) > 1)
				{
					result.push({at: t.at, apart: apart});
				}
			}

			return result;
		}

		// What is missing to the distances at the place
		function missing(others, at)
		{
			var result = 0;
			work += others.length;

			for (var i = 0; i < others.length; i++)
			{
				result = Math.max(result, others[i].apart - Math.abs(at - others[i].at));
			}

			return (result > tolerance) ? result : 0;
		}

		function missingOf(line, pts)
		{
			var result = 0;

			for (var k = 0; k + 1 < pts.length; k++)
			{
				var s = segment(pts, k);
				result += (s != null) ? missing(beside(line, pts, s), s.at) : 0;
			}

			return result;
		}

		// Whether a line in the way is too close to the route as it is drawn
		function isClose(line)
		{
			var a = line.anchors[0];
			var b = line.anchors[1];

			if (line.part.routes[line.edge.id].length > 0)
			{
				return missingOf(line, line.pts) > 0;
			}

			// Without waypoints the editor draws it from the one anchor to the
			// other: with a bend in the gap where they are not on one line, so
			// that it gets the straight line that libavoid found
			var raw = straighten(line.part.lines[line.edge.id]);
			var level = AvoidRouting.straightLine(raw);

			if (level == null)
			{
				return false;
			}

			var from = AvoidRouting.endBeside(line.source, null, line.edge.sourcePoint, raw[raw.length - 1]) || raw[0];
			var to = AvoidRouting.endBeside(line.target, null, line.edge.targetPoint, raw[0]) || raw[raw.length - 1];
			var axis = (level.vertical) ? 'x' : 'y';

			line.pts = [from, to];
			line.isBent = !near(a[axis], b[axis]);

			return [a, b].some(function(anchor)
			{
				var pts = [from, to].map(function(p)
				{
					return (level.vertical) ? {x: anchor.x, y: p.y} : {x: p.x, y: anchor.y};
				});

				return missingOf(line, pts) > 0;
			});
		}

		function rated(line, pts, shift)
		{
			var crossings = 0;

			for (var k = 0; k + 1 < pts.length; k++)
			{
				var s = segment(pts, k);
				var across = (s != null) ? taken[s.along] : [];
				work += across.length;

				for (var i = 0; i < across.length; i++)
				{
					var t = across[i];
					crossings += (t.at > s.lo + tolerance && t.at < s.hi - tolerance &&
						s.at > t.lo + tolerance && s.at < t.hi - tolerance) ? 1 : 0;
				}
			}

			return {pts: pts, missing: Math.round(missingOf(line, pts)), crossings: crossings, shift: shift};
		}

		// The route with its segments moved to the one side of its way
		function moved(line, side, order)
		{
			var pts = line.pts.map(function(p) { return {x: p.x, y: p.y}; });
			var shift = 0;

			for (var pass = 0, changed = true; pass < 3 && changed; pass++)
			{
				changed = false;

				for (var i = 0; i + 1 < pts.length && work < AvoidRouting.maxLineWork; i++)
				{
					var s = segment(pts, (order > 0) ? i : pts.length - 2 - i);
					var others = (s != null) ? beside(line, pts, s) : [];

					if (others.length > 0 && missing(others, s.at) > 0)
					{
						var to = place(line, pts, s, others, (s.forward == (s.axis == 'x')) ? side : -side);

						if (to != null && to != s.at)
						{
							pts[s.k][s.axis] = to;
							pts[s.k + 1][s.axis] = to;
							shift += Math.abs(to - s.at);
							changed = true;
						}
					}
				}
			}

			return rated(line, pts, shift);
		}

		// Where a segment has its distance: on the given side of its place, else
		// on the other one, else where most of it is left. Null if it cannot move
		function place(line, pts, s, others, side)
		{
			var clearances = [line.clearance, Math.min(line.clearance, spare)];
			var room = null;

			for (var i = 0; i < clearances.length; i++)
			{
				room = roomFor(line, pts, s, clearances[i]);

				for (var way = side, n = 0; n < 2; n++, way = -way)
				{
					var to = nextFree(others, s.at, way);

					if (to >= room.lo && to <= room.hi)
					{
						return to;
					}
				}
			}

			var places = others.map(function(other) { return other.at; }).concat([room.lo, room.hi]).filter(function(at)
			{
				return at >= room.lo && at <= room.hi;
			}).sort(function(a, b) { return a - b; });
			var best = null;
			var least = missing(others, s.at) - tolerance;

			for (i = 0; i < places.length && work < AvoidRouting.maxLineWork; i++)
			{
				[places[i], (i > 0) ? (places[i - 1] + places[i]) / 2 : places[i]].forEach(function(at)
				{
					at = Math.max(Math.ceil(room.lo), Math.min(Math.floor(room.hi), Math.round(at)));
					var left = missing(others, at);

					if (at >= room.lo && at <= room.hi && (left < least ||
						(best != null && left == least && Math.abs(at - s.at) < Math.abs(best - s.at))))
					{
						best = at;
						least = left;
					}
				});
			}

			return best;
		}

		// The next place in whole pixels, as those of waypoints, that has the
		// distance to all of them
		function nextFree(others, at, way)
		{
			var spans = others.map(function(other)
			{
				return {from: other.at * way - other.apart, to: other.at * way + other.apart};
			}).sort(function(a, b) { return a.from - b.from; });
			var result = at * way;
			work += spans.length;

			for (var i = 0; i < spans.length && spans[i].from + tolerance < result; i++)
			{
				if (spans[i].to - tolerance > result)
				{
					result = Math.ceil(spans[i].to - 1e-6);
				}
			}

			return result * way;
		}

		// From where to where a segment can move
		function roomFor(line, pts, s, clearance)
		{
			var size = (s.axis == 'x') ? 'w' : 'h';
			var length = (s.axis == 'x') ? 'h' : 'w';
			var lo = s.at - shiftOf(line);
			var hi = s.at + shiftOf(line);
			var last = pts.length - 2;

			function within(from, to)
			{
				lo = Math.max(lo, Math.min(s.at, from));
				hi = Math.min(hi, Math.max(s.at, to));
			}

			// Along the side of its shape
			[[s.k == 0, line.first, line.source], [s.k == last, line.last, line.target]].forEach(function(end)
			{
				if (end[0] && end[1] && end[2] != null)
				{
					var corner = Math.min(AvoidRouting.lineEnd, end[2][size] / 4);
					within(end[2][s.axis] + corner, end[2][s.axis] + end[2][size] - corner);
				}
				else if (end[0])
				{
					within(s.at, s.at);
				}
			});

			// The segments next to it keep their direction and some length
			[[pts[s.k - 1], pts[s.k], (s.k == 1) ? line.jetties[0] : 0],
				[pts[s.k + 2], pts[s.k + 1], (s.k == last - 1) ? line.jetties[1] : 0]].forEach(function(next)
			{
				if (next[0] == null)
				{
					return;
				}

				var by = next[0][s.axis] - s.at;
				var least = Math.max(clearance, next[2]);

				if (!near(next[0][s.along], next[1][s.along]))
				{
					within(s.at, s.at);
				}
				else if (by < 0)
				{
					within(next[0][s.axis] + Math.min(-by, least), hi);
				}
				else
				{
					within(lo, next[0][s.axis] - Math.min(by, least));
				}
			});

			work += line.boxes.length + line.around.length;

			line.boxes.forEach(function(b)
			{
				var aside = Math.max(b[s.along] - s.hi, s.lo - b[s.along] - b[length]);
				var ahead = b[s.axis] - s.at;
				var behind = s.at - b[s.axis] - b[size];

				if (aside >= clearance || (s.k == 0 && b === line.source) || (s.k == last && b === line.target))
				{
					return;
				}

				if (ahead >= 0)
				{
					within(lo, b[s.axis] - clearance);
				}
				else if (behind >= 0)
				{
					within(b[s.axis] + b[size] + clearance, hi);
				}
			});

			// A segment inside of a container stays inside
			line.around.forEach(function(b)
			{
				if (s.at >= b[s.axis] && s.at <= b[s.axis] + b[size] && s.lo >= b[s.along] && s.hi <= b[s.along] + b[length])
				{
					within(b[s.axis] + clearance, b[s.axis] + b[size] - clearance);
				}
			});

			return {lo: lo, hi: hi};
		}

		function store(line)
		{
			var pts = line.pts;

			line.part.lines[line.edge.id] = pts;
			line.part.routes[line.edge.id] = (pts.length == 2) ?
				(AvoidRouting.laneWaypoints(pts, line.anchors[0], line.anchors[1], line.source, line.target) || []) :
				pts.slice((line.first) ? 1 : 0, (line.last) ? -1 : pts.length).map(function(p)
				{
					return {x: Math.round(p.x), y: Math.round(p.y)};
				});
		}
	};

	/**
	 * Largest number of connectors, and of segments of their routes, that
	 * computeRoutes looks for shared lines among (sharedLanes): the work grows
	 * with the square of both.
	 */
	AvoidRouting.maxSharedLanes = 100;
	AvoidRouting.maxSharedParts = 2000;

	/**
	 * Returns {count, edges}: how many pairs of the given edges run on the same
	 * line, at least one of the two in a lane (inLane returns true for it), and
	 * the edges in lanes in these pairs in the given order. lines: the points of
	 * the routes by the id of the edge, an edge without a route counts in no
	 * pair. An approximation: parts less than 1 px apart along more than 1 px.
	 * The segments at one fixed connection point do not count, as all edges of
	 * that point share its line. No pairs above maxSharedParts segments.
	 */
	AvoidRouting.sharedLanes = function(edges, lines, inLane)
	{
		var total = 0;
		var parts = edges.map(function(e)
		{
			var pts = lines[e.id] || [];
			var result = [];

			for (var i = 1; i < pts.length; i++)
			{
				// The fixed connection points that it starts and ends at
				var at = [];

				if (i == 1 && e.sourceConstraint != null)
				{
					at.push(pts[0]);
				}

				if (i == pts.length - 1 && e.targetConstraint != null)
				{
					at.push(pts[i]);
				}

				result.push({at: at, x0: Math.min(pts[i - 1].x, pts[i].x), x1: Math.max(pts[i - 1].x, pts[i].x),
					y0: Math.min(pts[i - 1].y, pts[i].y), y1: Math.max(pts[i - 1].y, pts[i].y)});
			}

			total += result.length;

			return result;
		});

		if (total > AvoidRouting.maxSharedParts)
		{
			return {count: 0, edges: []};
		}

		// The parts of a line that both share, across and along it
		function meet(a, b)
		{
			if (a.at.some(function(p)
			{
				return b.at.some(function(q) { return Math.abs(p.x - q.x) < 1 && Math.abs(p.y - q.y) < 1; });
			}))
			{
				return false;
			}

			var x = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
			var y = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
			var vertical = Math.max(a.x1 - a.x0, b.x1 - b.x0) < 1;
			var horizontal = Math.max(a.y1 - a.y0, b.y1 - b.y0) < 1;

			return (vertical && y > 1 && x > -1) || (horizontal && x > 1 && y > -1);
		}

		var found = Object.create(null);
		var count = 0;

		for (var i = 0; i < edges.length; i++)
		{
			for (var k = i + 1; k < edges.length; k++)
			{
				if ((inLane(edges[i]) || inLane(edges[k])) && parts[i].some(function(a)
				{
					return parts[k].some(function(b) { return meet(a, b); });
				}))
				{
					found[edges[i].id] = true;
					found[edges[k].id] = true;
					count++;
				}
			}
		}

		return {count: count, edges: edges.filter(function(e) { return found[e.id] === true && inLane(e); })};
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
	 *        sourceJetty?,targetJetty?,sourceRoom?,targetRoom?,keepRoute?,
	 *        edgeSpacing?}>} edges
	 *        Edges referencing vertex ids. edgeSpacing puts the edge in a lane
	 *        (see opts.edgeSpacing). An end may instead be a DANGLING free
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
	 *        *Room = the minimum length of the first/last segment in px where
	 *        the edge turns back beside that shape, for every kind of end, so
	 *        that its arrow has room (addEndRooms). 0 keeps the end as
	 *        libavoid found it, also where the lane of another edge would push
	 *        it; without it the lane only moves along with others, unless
	 *        keepRoute is true: every lane of this edge then stays, and the
	 *        lane of another edge stops in front of it. Without a room above 0
	 *        in the solve, all routes are as before.
	 *        keepRoute: false of every edge of the solve (new connectors)
	 *        keeps pins of different ends at one point apart (freePin) and
	 *        lanes off one line in a narrow corridor (sharedLanes).
	 * @param {{shapeBufferDistance?:number,idealNudgingDistance?:number,
	 *        nudgeShapeSegments?:boolean,edgeSpacing?:number,
	 *        parts?:Array,skip?:Object,lines?:Array|Function}} [opts]
	 *        Defaults: 16 / 14 / false / none. parts: an array that takes this
	 *        solve for addEndRooms with other solves, which the caller runs:
	 *        the routes lack the room for the arrows until then; skip has the
	 *        ids of its edges whose routes the caller does not use. lines: the
	 *        lines of edges that are not in the solve and stay where they are
	 *        (linesOf), which the routes keep off (keepOffLines); with parts it
	 *        is the caller who runs that too. Without it the routes are as
	 *        before.
	 *        nudgeShapeSegments nudges apart the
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
	 *        on and orders the connectors by id, also those without lanes in
	 *        the same solve), and a straight route of a connector in a lane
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

		// Only new connectors, as the caller says (keepRoute: false of every one):
		// what is new here is for these alone, the others route as ever
		var fresh = edges.length > 0 && edges.every(function(e)
		{
			return e == null || e.keepRoute === false;
		});

		for (var li = 0; li < edges.length; li++)
		{
			var ls = (edges[li] != null) ? AvoidRouting.laneSpacing(edges[li].edgeSpacing) : null;

			// A loop has no route (see solveWith), so it asks new lanes for no distance
			if (fresh && ls != null && edges[li].source != null && edges[li].source === edges[li].target)
			{
				continue;
			}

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

			// libavoid puts the first connector of a group of lanes on the
			// right or bottom: in the order of the ids, so that the lanes do not
			// depend on the order in which the connectors are given
			edges = edges.slice().sort(function(a, b)
			{
				var ia = (a != null) ? String(a.id) : '';
				var ib = (b != null) ? String(b.id) : '';

				return (ia < ib) ? -1 : ((ia > ib) ? 1 : 0);
			});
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
		var withContainers = vertices;
		vertices = AvoidRouting.filterEnclosing(vertices, edges);

		// The routes with both ends as libavoid gave them, and the clearance
		// that each was found at (addEndRooms)
		var lines = Object.create(null);
		var clearances = Object.create(null);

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

		// One libavoid solve of batch at the given clearance around the given
		// obstacles. Returns {routes, points, failed}: the routed edges' bends
		// by edge id, every route's points (endpoints included) and the edges
		// libavoid found NO route for (isFallbackRoute), in batch order.
		function solveWith(batch, clearance, obstacles)
		{
			var result = {routes: Object.create(null), points: [], failed: []};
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

			// The shape of an end. A new connector without one there has none, also
			// where a shape has the id null or undefined
			function boundsOf(id)
			{
				return (fresh && id == null) ? null : bounds[id];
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
				if (e != null && (boundsOf(e.source) != null || e.sourcePoint != null) &&
					(boundsOf(e.target) != null || e.targetPoint != null) &&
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
			try { router.setRoutingParameter(Avoid.RoutingParameter.idealNudgingDistance, nudge); } catch (e) {}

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
			// in the first end's order. Among new connectors only (fresh), a pin
			// at the point of another class (the middle of a side as a fixed
			// point and in a mask) is moved into the shape by pinShift, which
			// keeps its line; the others keep the route that they have without.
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

					// A pin that the set of a new connector has twice is one
					var known = Object.create(null);

					for (k = 0; k < pins.length; k++)
					{
						var name = pins[k].x + ',' + pins[k].y + ',' + pins[k].dir;

						if (fresh && known[name] === true)
						{
							continue;
						}

						known[name] = true;

						// Registers itself with the ShapeRef (freed with the
						// router); the wrapper is only kept to make it shareable.
						var at = (fresh) ? AvoidRouting.freePin(pins[k], bounds[vid],
							pinPoints[vid] = pinPoints[vid] || Object.create(null)) : pins[k];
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
				var sb = boundsOf(e.source);
				var tb = boundsOf(e.target);
				var sPins = (sb != null) ? AvoidRouting.endPins(sb,
					e.sourceConstraint, e.sourceSides, e.sourcePoints) : null;
				var tPins = (tb != null) ? AvoidRouting.endPins(tb,
					e.targetConstraint, e.targetSides, e.targetPoints) : null;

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
			var dirty = false;

			for (i = 0; i < conns.length; i++)
			{
				var c = conns[i];

				if (c.scp == null && c.tcp == null)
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
			var read = [];
			var taken = [];

			for (i = 0; i < conns.length; i++)
			{
				var pts = readRoute(conns[i].conn);

				if (AvoidRouting.isFallbackRoute(pts, conns[i].sourcePins, conns[i].targetPins,
					conns[i].sourceCentre, conns[i].targetCentre))
				{
					result.failed.push(conns[i].edge);
					continue;
				}

				var wps = [];

				for (var k = 1; k < pts.length - 1; k++)
				{
					if (collinear(pts[k - 1], pts[k], pts[k + 1]))
					{
						continue;
					}

					wps.push({x: Math.round(pts[k].x), y: Math.round(pts[k].y)});
				}

				var inLane = allLanes != null || laneIds[conns[i].edge.id] === true;
				var lane = (lanes && wps.length == 0) ? AvoidRouting.laneWaypoints(pts,
					conns[i].sourceAnchor, conns[i].targetAnchor, boundsOf(conns[i].edge.source),
					boundsOf(conns[i].edge.target)) : null;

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

				read.push({conn: conns[i], pts: pts, wps: wps, lane: lane});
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
				lines[r.conn.edge.id] = r.pts;
				clearances[r.conn.edge.id] = clearance;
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

		// One solve of batch at the given clearance. Writes the routed edges
		// into out; returns the edges libavoid found NO route for, in batch
		// order, for the retry below. The obstacles are limited to a region
		// around the batch's ends: the cost of a solve grows with the number
		// of obstacles (~400ms for one edge among 2600 shapes), not with the
		// distance the routes cover. A route that keeps the clearance from
		// the region's border is also valid with all obstacles and, as fewer
		// obstacles never make the best route worse, also a best route with
		// all obstacles. Routes closer to the border are solved again in a
		// larger region. A connector without a route in the region has none
		// with all obstacles either, as more obstacles never open up a route.
		function solve(batch, clearance)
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
				var result = solveWith(batch, clearance, (region != null) ?
					AvoidRouting.obstaclesIn(vertices, region) : vertices);

				if (region == null || AvoidRouting.routesInside(
					result.points, region, clearance))
				{
					for (var id in result.routes)
					{
						out[id] = result.routes[id];
					}

					return result.failed;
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
		var failed = solve(edges, buffer);

		for (var retry = Math.floor(buffer / 2); failed.length > 0 && retry >= 2;
			retry = Math.floor(retry / 2))
		{
			failed = solve(failed, retry);
		}

		// New lanes that lie on the same line all the same, as the clearance
		// leaves no room to nudge them in a narrow corridor, are solved again on
		// their own in the same way, each time only kept if fewer share a line,
		// also with the connectors without a lane, which stay.
		function inLane(e)
		{
			return allLanes != null || laneIds[e.id] === true;
		}

		// The lines that the editor draws the routes with: without waypoints from
		// the one anchor to the other, with a step half way, not where libavoid
		// had them
		function drawnLines()
		{
			var result = Object.create(null);
			var shapeOf = function(id)
			{
				return (id != null) ? terminals[id] : null;
			};

			checked.forEach(function(e)
			{
				var pts = (out[e.id] != null) ? AvoidRouting.lineOf(shapeOf(e.source), shapeOf(e.target), e, out[e.id]).pts : [];

				if (pts.length > 1 && pts.every(function(p) { return p != null; }))
				{
					var level = (out[e.id].length == 0) ? AvoidRouting.straightLine(lines[e.id]) : null;

					if (level != null)
					{
						var x = (pts[0].x + pts[1].x) / 2;
						var y = (pts[0].y + pts[1].y) / 2;

						pts = [pts[0], (level.vertical) ? {x: pts[0].x, y: y} : {x: x, y: pts[0].y},
							(level.vertical) ? {x: pts[1].x, y: y} : {x: x, y: pts[1].y}, pts[1]];
					}

					result[e.id] = straighten(pts);
				}
			});

			return result;
		}

		var checked = (lanes && fresh) ? edges.filter(function(e) { return e != null; }) : [];
		var shared = (checked.length > 1 && checked.length <= AvoidRouting.maxSharedLanes) ?
			AvoidRouting.sharedLanes(checked, drawnLines(), inLane) : null;

		for (retry = Math.floor(buffer / 2); shared != null && shared.count > 0 && retry >= 2;
			retry = Math.floor(retry / 2))
		{
			var before = shared.edges.map(function(e)
			{
				return {id: e.id, route: out[e.id], line: lines[e.id], clearance: clearances[e.id]};
			});

			var unrouted = solve(shared.edges, retry).length;
			var after = AvoidRouting.sharedLanes(checked, drawnLines(), inLane);

			if (unrouted == 0 && after.count < shared.count)
			{
				shared = after;
			}
			else
			{
				before.forEach(function(item)
				{
					out[item.id] = item.route;
					lines[item.id] = item.line;
					clearances[item.id] = item.clearance;
				});
			}
		}

		var part = {vertices: vertices, edges: edges, routes: out, all: withContainers,
			lines: lines, clearances: clearances, edgeSpacing: allLanes,
			skip: (opts != null) ? opts.skip : null};

		if (opts != null && opts.parts != null)
		{
			opts.parts.push(part);
		}
		else
		{
			AvoidRouting.addEndRooms([part], AvoidRouting.keepOffLines([part], (opts != null) ? opts.lines : null));
		}

		return out;
	};

	globalThis.AvoidRouting = AvoidRouting;
})();
