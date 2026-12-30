// The thread of libavoid-time-limit.js: routes one XML after the other. Posts
// { xml, done }: first, where the pass has a step that can take minutes, the XML
// without it (done false), then the result.

import { parentPort, workerData } from "node:worker_threads";
import { ROUTING_CORE } from "./cdn-cache.js";
import { routeXml } from "./libavoid-pass.js";

// The source the server uses, also where it was set after its start
ROUTING_CORE.url = workerData.routingCoreUrl;

parentPort.on("message", async function(xml)
{
  const routed = await routeXml(xml, function(limited)
  {
    parentPort.postMessage({ xml: limited, done: false });
  });

  parentPort.postMessage({ xml: routed, done: true });
});
