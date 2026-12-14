const { onRequest } = require("firebase-functions/v2/https");
const { logger } = require("firebase-functions");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore } = require("firebase-admin/firestore");
const { InstancesClient, ZoneOperationsClient } = require("@google-cloud/compute");

initializeApp();

let instancesClient = null;
let zoneOperationsClient = null;
let firestoreClient = null;

function getInstancesClient() {
  if (!instancesClient) {
    instancesClient = new InstancesClient();
  }
  return instancesClient;
}

function getZoneOperationsClient() {
  if (!zoneOperationsClient) {
    zoneOperationsClient = new ZoneOperationsClient();
  }
  return zoneOperationsClient;
}

function getDb() {
  if (!firestoreClient) {
    firestoreClient = getFirestore();
  }
  return firestoreClient;
}

/**
 * Load and validate runtime configuration from environment variables.
 */
function getConfig() {
  const project =
    process.env.VM_PROJECT ||
    process.env.GCLOUD_PROJECT ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    process.env.GCP_PROJECT ||
    "";
  const zone = process.env.GCP_ZONE || "";
  const instance = process.env.VM_INSTANCE || "";
  const statusPort = process.env.STATUS_PORT || "";
  const allowedEmails = new Set(
    (process.env.ALLOWED_EMAILS || "")
      .split(",")
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean)
  );

  return { project, zone, instance, statusPort, allowedEmails };
}

/**
 * Verify Firebase ID token and enforce email allowlist.
 */
async function authenticateRequest(req, allowedEmails) {
  const authHeader = req.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) {
    return { ok: false, status: 401, error: "Missing Bearer token." };
  }

  const idToken = authHeader.slice("Bearer ".length).trim();
  if (!idToken) {
    return { ok: false, status: 401, error: "Empty Bearer token." };
  }

  let decoded;
  try {
    decoded = await getAuth().verifyIdToken(idToken);
  } catch (err) {
    logger.warn("Token verification failed", { message: err.message });
    return { ok: false, status: 401, error: "Invalid or expired ID token." };
  }

  const email = (decoded.email || "").toLowerCase();
  if (!decoded.email_verified || !email || !allowedEmails.has(email)) {
    logger.warn("Unauthorized VM control attempt", { email: email || "unknown" });
    return {
      ok: false,
      status: 403,
      error: "Account is not authorized to manage this VM.",
    };
  }

  return { ok: true, user: { uid: decoded.uid, email } };
}

/**
 * Extract the short resource name from a Compute Engine resource URL.
 */
function shortName(url) {
  if (!url || typeof url !== "string") return null;
  const parts = url.split("/");
  return parts[parts.length - 1] || null;
}

/**
 * Format Compute Engine instance metadata for the dashboard.
 */
function formatInstance(vm, zone) {
  const primaryNic = vm.networkInterfaces && vm.networkInterfaces[0];
  const accessConfig =
    primaryNic && primaryNic.accessConfigs && primaryNic.accessConfigs[0];

  return {
    name: vm.name,
    zone,
    status: vm.status,
    machineType: shortName(vm.machineType),
    internalIp: primaryNic ? primaryNic.networkIP || null : null,
    externalIp: accessConfig ? accessConfig.natIP || null : null,
    lastStartTimestamp: vm.lastStartTimestamp || null,
    lastStopTimestamp: vm.lastStopTimestamp || null,
  };
}

/**
 * Build a deterministic Firestore document ID for a VM run.
 */
function runDocId(instance, startTime) {
  const iso = new Date(startTime).toISOString().replace(/[:.]/g, "-");
  return `${instance}__${iso}`;
}

/**
 * Persist observed VM run metadata (including assigned external IP) to Firestore.
 * Fails gracefully if Firestore is not provisioned.
 */
async function recordRunState(instance, formattedVm) {
  if (!formattedVm.lastStartTimestamp) return;

  try {
    const db = getDb();
    const docRef = db
      .collection("vm_runs")
      .doc(runDocId(instance, formattedVm.lastStartTimestamp));

    const payload = {
      instance,
      startTime: formattedVm.lastStartTimestamp,
      updatedAt: new Date().toISOString(),
    };

    if (formattedVm.externalIp) {
      payload.externalIp = formattedVm.externalIp;
    }

    if (
      formattedVm.lastStopTimestamp &&
      new Date(formattedVm.lastStopTimestamp) >=
        new Date(formattedVm.lastStartTimestamp)
    ) {
      payload.stopTime = formattedVm.lastStopTimestamp;
    }

    await docRef.set(payload, { merge: true });
  } catch (err) {
    logger.debug("Skipping Firestore run persistence", { message: err.message });
  }
}

/**
 * Load previously persisted runs from Firestore.
 */
async function loadStoredRuns(instance) {
  try {
    const db = getDb();
    const snap = await db
      .collection("vm_runs")
      .where("instance", "==", instance)
      .get();

    const stored = [];
    snap.forEach((doc) => {
      const data = doc.data();
      if (data && data.startTime) {
        stored.push({
          startTime: data.startTime,
          stopTime: data.stopTime || null,
          externalIp: data.externalIp || null,
        });
      }
    });
    return stored;
  } catch (err) {
    logger.debug("Skipping Firestore run load", { message: err.message });
    return [];
  }
}

/**
 * Classify a Compute Engine zone operation as 'start' or 'stop', or null if unrelated.
 */
function classifyOperation(opType) {
  if (!opType || typeof opType !== "string") return null;
  const normalized = opType.toLowerCase();
  if (normalized.endsWith("start") || normalized.endsWith("insert")) {
    return "start";
  }
  if (normalized.endsWith("stop")) {
    return "stop";
  }
  return null;
}

/**
 * Pair chronological Compute Engine start/stop operations into run intervals.
 */
function buildRunsFromOperations(operations, instance, formattedVm, storedRuns) {
  const targetSuffix = `/instances/${instance}`;
  const events = [];

  for (const op of operations) {
    if (op.status !== "DONE") continue;
    if (!op.targetLink || !op.targetLink.endsWith(targetSuffix)) continue;

    const kind = classifyOperation(op.operationType);
    const timestamp = op.endTime || op.startTime || op.insertTime;
    if (!kind || !timestamp) continue;

    events.push({ kind, timestamp, ms: new Date(timestamp).getTime() });
  }

  events.sort((a, b) => a.ms - b.ms);

  const runs = [];
  let activeRun = null;

  for (const ev of events) {
    if (ev.kind === "start") {
      if (!activeRun) {
        activeRun = {
          startTime: ev.timestamp,
          stopTime: null,
          externalIp: null,
        };
      }
    } else if (ev.kind === "stop") {
      if (activeRun) {
        activeRun.stopTime = ev.timestamp;
        runs.push(activeRun);
        activeRun = null;
      }
    }
  }

  if (activeRun) {
    runs.push(activeRun);
  }

  // Ensure the VM's latest start/stop timestamps are represented even if operations aged out
  if (formattedVm.lastStartTimestamp) {
    const lastStartMs = new Date(formattedVm.lastStartTimestamp).getTime();
    const existing = runs.find(
      (r) => Math.abs(new Date(r.startTime).getTime() - lastStartMs) < 120_000
    );
    if (!existing) {
      const hasStop =
        formattedVm.lastStopTimestamp &&
        new Date(formattedVm.lastStopTimestamp).getTime() >= lastStartMs;
      runs.push({
        startTime: formattedVm.lastStartTimestamp,
        stopTime: hasStop ? formattedVm.lastStopTimestamp : null,
        externalIp: formattedVm.externalIp || null,
      });
    }
  }

  // Merge stored runs (preserving historical external IPs and older runs)
  for (const stored of storedRuns) {
    const storedMs = new Date(stored.startTime).getTime();
    const match = runs.find(
      (r) => Math.abs(new Date(r.startTime).getTime() - storedMs) < 120_000
    );
    if (match) {
      if (!match.externalIp && stored.externalIp) {
        match.externalIp = stored.externalIp;
      }
      if (!match.stopTime && stored.stopTime) {
        match.stopTime = stored.stopTime;
      }
    } else {
      runs.push({
        startTime: stored.startTime,
        stopTime: stored.stopTime || null,
        externalIp: stored.externalIp || null,
      });
    }
  }

  // Attach live external IP to the currently running session
  const nowMs = Date.now();
  const isRunning = (formattedVm.status || "").toUpperCase() === "RUNNING";
  runs.sort((a, b) => new Date(b.startTime).getTime() - new Date(a.startTime).getTime());

  if (isRunning && runs.length > 0 && !runs[0].stopTime && formattedVm.externalIp) {
    runs[0].externalIp = formattedVm.externalIp;
  }

  return runs.map((run) => {
    const startMs = new Date(run.startTime).getTime();
    const stopMs = run.stopTime ? new Date(run.stopTime).getTime() : null;
    const durationMs =
      stopMs !== null ? Math.max(0, stopMs - startMs) : Math.max(0, nowMs - startMs);

    return {
      startTime: run.startTime,
      stopTime: run.stopTime,
      durationMs,
      externalIp: run.externalIp || null,
      isRunning: run.stopTime === null && isRunning,
    };
  });
}

/**
 * Fetch recent runs for the VM from Compute Engine zone operations + Firestore.
 */
async function fetchVmRuns(project, zone, instance) {
  const instances = getInstancesClient();
  const opsClient = getZoneOperationsClient();

  const [[vm], [operations], storedRuns] = await Promise.all([
    instances.get({ project, zone, instance }),
    opsClient.list({ project, zone, maxResults: 250 }),
    loadStoredRuns(instance),
  ]);

  const formattedVm = formatInstance(vm, zone);
  await recordRunState(instance, formattedVm);

  const runs = buildRunsFromOperations(
    operations || [],
    instance,
    formattedVm,
    storedRuns
  );

  const totalRuntimeMs = runs.reduce((acc, r) => acc + r.durationMs, 0);

  return {
    instance,
    zone,
    status: formattedVm.status,
    runs,
    summary: {
      totalRuns: runs.length,
      totalRuntimeMs,
    },
  };
}

/**
 * Fetch an upstream path from the VM's kreier/status container, trying configured
 * or default ports (80, then 8000).
 */
async function fetchFromStatusContainer(externalIp, upstreamPath, req, configuredPort) {
  const ports = configuredPort ? [configuredPort] : ["80", "8000"];
  const headers = {};
  const accept = req.get("Accept");
  const contentType = req.get("Content-Type");
  if (accept) headers["Accept"] = accept;
  if (contentType) headers["Content-Type"] = contentType;

  const makeInit = () => {
    const init = {
      method: req.method,
      headers,
      signal: AbortSignal.timeout(5000),
    };
    if (req.method !== "GET" && req.method !== "HEAD" && req.rawBody) {
      init.body = req.rawBody;
    }
    return init;
  };

  if (ports.length === 1) {
    const portSuffix = ports[0] === "80" ? "" : `:${ports[0]}`;
    return fetch(`http://${externalIp}${portSuffix}${upstreamPath}`, makeInit());
  }

  return Promise.any(
    ports.map((port) => {
      const portSuffix = port === "80" ? "" : `:${port}`;
      return fetch(`http://${externalIp}${portSuffix}${upstreamPath}`, makeInit());
    })
  );
}

/**
 * Proxy /status and /status/** requests to the running VM's kreier/status container.
 */
async function handleStatusProxy(req, res, config) {
  const { project, zone, instance, statusPort } = config;
  const [vm] = await getInstancesClient().get({ project, zone, instance });
  const formattedVm = formatInstance(vm, zone);

  if (
    (formattedVm.status || "").toUpperCase() !== "RUNNING" ||
    !formattedVm.externalIp
  ) {
    if (req.path.startsWith("/status/api")) {
      res.status(503).json({
        error: `VM is not running (status: ${formattedVm.status || "UNKNOWN"}).`,
      });
      return;
    }

    res.status(503).type("html").send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>kreier/status — VM Offline</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; display: grid; place-items: center; min-height: 100vh; margin: 0; }
    .box { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 2rem; max-width: 440px; text-align: center; }
    a { display: inline-block; margin-top: 1rem; padding: 0.6rem 1.1rem; background: #3b82f6; color: #fff; text-decoration: none; border-radius: 8px; font-weight: 600; }
    code { background: #0f172a; padding: 0.15rem 0.4rem; border-radius: 4px; }
  </style>
</head>
<body>
  <div class="box">
    <h1>VM is ${formattedVm.status || "OFFLINE"}</h1>
    <p><code>${instance}</code> is not currently running, so <code>kreier/status</code> is unavailable.</p>
    <a href="/">Go to VM Dashboard</a>
  </div>
</body>
</html>`);
    return;
  }

  const upstreamPath = req.originalUrl || req.url || req.path;
  try {
    const upstreamRes = await fetchFromStatusContainer(
      formattedVm.externalIp,
      upstreamPath,
      req,
      statusPort
    );

    const contentType = upstreamRes.headers.get("content-type");
    const cacheControl = upstreamRes.headers.get("cache-control");
    if (contentType) res.set("Content-Type", contentType);
    if (cacheControl) res.set("Cache-Control", cacheControl);

    const body = Buffer.from(await upstreamRes.arrayBuffer());
    res.status(upstreamRes.status).send(body);
  } catch (err) {
    logger.warn("Status proxy upstream error", {
      externalIp: formattedVm.externalIp,
      path: upstreamPath,
      message: err.message,
    });
    res.status(502).json({
      error: "Failed to reach kreier/status container on the VM.",
    });
  }
}

exports.vmControl = onRequest(
  { region: "us-central1", cors: false, memory: "512MiB" },
  async (req, res) => {
    const config = getConfig();
    const { project, zone, instance, allowedEmails } = config;
    if (!project || !zone || !instance) {
      logger.error("Missing VM configuration", { project, zone, instance });
      res.status(500).json({
        error:
          "Server is missing VM_PROJECT, GCP_ZONE, or VM_INSTANCE configuration.",
      });
      return;
    }

    // Subfolder proxy for kreier/status (/status and /status/**)
    if (req.path === "/status" || req.path.startsWith("/status/")) {
      try {
        await handleStatusProxy(req, res, config);
      } catch (err) {
        logger.error("Status proxy error", { message: err.message });
        res.status(500).json({ error: "Failed to proxy /status request." });
      }
      return;
    }

    res.set("Cache-Control", "no-store");

    const authResult = await authenticateRequest(req, allowedEmails);
    if (!authResult.ok) {
      res.status(authResult.status).json({ error: authResult.error });
      return;
    }

    // Normalize path whether invoked via Hosting rewrite (/api/status) or directly (/status)
    const route = req.path.replace(/^\/api/, "") || "/";

    try {
      const client = getInstancesClient();

      if (req.method === "GET" && route === "/status") {
        const [vm] = await client.get({ project, zone, instance });
        const formatted = formatInstance(vm, zone);
        await recordRunState(instance, formatted);
        res.status(200).json(formatted);
        return;
      }

      if (req.method === "GET" && route === "/runs") {
        const result = await fetchVmRuns(project, zone, instance);
        res.status(200).json(result);
        return;
      }

      if (req.method === "POST" && (route === "/start" || route === "/stop")) {
        const action = route.slice(1);
        logger.info(`VM ${action} requested`, {
          actor: authResult.user.email,
          project,
          zone,
          instance,
        });

        const [operation] =
          action === "start"
            ? await client.start({ project, zone, instance })
            : await client.stop({ project, zone, instance });

        res.status(202).json({
          action,
          instance,
          zone,
          operation: operation.name || null,
          status: operation.status || "RUNNING",
        });
        return;
      }

      res.status(404).json({ error: "Not found." });
    } catch (err) {
      logger.error("Compute Engine API error", {
        route,
        method: req.method,
        message: err.message,
      });
      res.status(500).json({
        error: "Failed to communicate with Compute Engine API.",
      });
    }
  }
);
