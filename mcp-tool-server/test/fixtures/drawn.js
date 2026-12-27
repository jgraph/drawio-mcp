// How draw.io draws the shapes and lines of a diagram's XML, as far as the
// passes and the routers decide it: for each cell with a geometry its parent,
// where it is, its points and the keys of its style that lead a line. For the
// tests of both servers that existing diagrams stay as they are
// (existing-diagrams.test.js).

const KEYS = /^(edgeStyle|elbow|curved|orthogonal|rounded|jettySize|(source|target)(JettySize|PerimeterSpacing|PortConstraint)|(exit|entry)(X|Y|Dx|Dy|Perimeter)|libavoidRouting|labelPerimeter)=/;

function attribute(tag, name)
{
  const m = new RegExp("\\s" + name + '="([^"]*)"').exec(tag);

  return (m != null) ? m[1] : null;
}

/**
 * @param {string} xml
 * @returns {string[]} one line per cell, in the order of the XML
 */
export function drawn(xml)
{
  const lines = [];

  for (const m of xml.matchAll(/(?:<(?:object|UserObject)\s[^>]*?\sid="([^"]*)"[^>]*>\s*)?(<mxCell\b[^>]*[^/>]>)([\s\S]*?)<\/mxCell>/g))
  {
    const geometry = /<mxGeometry\b[^>]*>/.exec(m[3]);

    if (geometry == null)
    {
      continue;
    }

    const id = (m[1] != null) ? m[1] : attribute(m[2], "id");
    const box = ["x", "y", "width", "height"].map(function(name) { return Number(attribute(geometry[0], name) || 0); });
    const points = Array.from(m[3].matchAll(/<mxPoint\b[^>]*>/g), function(p)
    {
      return (attribute(p[0], "as") || "") + "(" + Number(attribute(p[0], "x") || 0) + "," + Number(attribute(p[0], "y") || 0) + ")";
    });
    const style = (attribute(m[2], "style") || "").split(";").filter(function(entry) { return KEYS.test(entry); });

    lines.push(id + " in " + attribute(m[2], "parent") + ": " + box.join(",") + " " + points.join(" ") + " " + style.join(";"));
  }

  return lines;
}
