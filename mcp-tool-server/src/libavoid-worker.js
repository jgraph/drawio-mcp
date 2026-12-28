// The thread of libavoid-time-limit.js: routes one XML after the other.

import { parentPort, workerData } from "node:worker_threads";
import { ROUTING_CORE } from "./cdn-cache.js";
import { routeXml } from "./libavoid-pass.js";

// The source the server uses, also where it was set after its start
ROUTING_CORE.url = workerData.routingCoreUrl;

parentPort.on("message", async function(xml)
{
  parentPort.postMessage(await routeXml(xml));
});
