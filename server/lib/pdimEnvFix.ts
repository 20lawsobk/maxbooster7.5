/**
 * Establish the one canonical local PDIM endpoint before any client or child
 * process reads storage configuration. Historical remote PDIM and MaxCore
 * environment values are deliberately ignored.
 *
 * This file MUST be the first import in server/index.ts so every later module
 * and supervised child inherits the same loopback endpoint and private token.
 */

import { logger } from "../logger.js";
import { loopbackUrl, runtimePorts } from "../config/ports.js";
import { publicMaxcoreBaseUrl, publicPdimExecUrl } from "../config/serviceUrls.js";
import { randomBytes } from "node:crypto";

const localExecUrl =
  `${loopbackUrl(runtimePorts.localPdim)}/api/redis/instances/local/exec`;
const channelToken =
  process.env.PDIM_LOCAL_CHANNEL_TOKEN || randomBytes(32).toString("hex");
const previousPdimUrl =
  process.env.STORAGE_HTTP_URL || process.env.PDIM_EXEC_URL ||
  process.env.PDIM_HTTP_EXEC_URL || "";

process.env.PDIM_LOCAL_CHANNEL_TOKEN = channelToken;
process.env.STORAGE_HTTP_URL = localExecUrl;
process.env.PDIM_EXEC_URL = localExecUrl;
process.env.PDIM_HTTP_EXEC_URL = localExecUrl;
process.env.STORAGE_BEARER_TOKEN = channelToken;
process.env.PDIM_EXEC_TOKEN = channelToken;
process.env.PDIM_BEARER_TOKEN = channelToken;
process.env.POCKET_DIMENSION_KEY = channelToken;
process.env.PDIM_FORCE_REMOTE = "0";

// Preserve the disable switch for isolated checks, but never preserve an
// external origin or peer credential when the local MaxCore service is off.
if (process.env.MAXCORE_LOCAL === "0") {
  process.env.MAXCORE_URL = "";
  process.env.PDIM_URL = "";
  process.env.AI_SERVER_URL = "";
} else {
  // Public addresses follow the app URL and are served by the authenticated
  // /internal proxies. The latency-sensitive in-process clients keep the
  // loopback endpoints through AI_SERVER_URL and PDIM_EXEC_URL.
  process.env.MAXCORE_URL = publicMaxcoreBaseUrl();
  process.env.PDIM_URL = publicPdimExecUrl();
  process.env.AI_SERVER_URL = loopbackUrl(runtimePorts.maxcoreApi);
}
// AI_SERVER_KEY is an obsolete external service credential. Internal callers
// use the dedicated connector and private channel token instead.
process.env.AI_SERVER_KEY = "";
delete process.env.PEER_TRAINING_NODE;
delete process.env.MBS_AI_TRAINING_URL;
delete process.env.MBS_AI_TRAINING_KEY;
delete process.env.PDIM_BASE_URL;
delete process.env.PDIM_AUTH_TOKEN;
delete process.env.PDIM_INSTANCE_ID;

if (previousPdimUrl && previousPdimUrl !== localExecUrl) {
  logger.info(
    `[PDIM] Replaced legacy endpoint configuration with the local subsystem (${localExecUrl})`,
  );
}
