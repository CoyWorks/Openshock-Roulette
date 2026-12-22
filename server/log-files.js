const fs = require("fs");
const os = require("os");
const path = require("path");

const ROUTINE_REQUESTS = new Set([
  "/api/host/state", "/api/host/spinner-commands", "/api/output-status", "/api/session", "/api/objectives",
  "/api/player-links", "/api/role-links", "/api/audience/state", "/api/setup/state", "/api/intiface/state", "/api/diagnostics/state"
]);

// Pages repeat these requests every few seconds. They only matter when they fail or are slow.
function isRoutineRequest({ method, path: requestPath = "", statusCode }) {
  const pathname = requestPath.split("?")[0];
  return method === "GET" && statusCode < 400 && (ROUTINE_REQUESTS.has(pathname) || /^\/api\/player\/[^/]+\/state$/.test(pathname));
}

// Writes in batches in the background, so logging never delays an activation or Stop command.
function createLogWriter({ directory, limits, delayMs = 250, warn = console.warn }) {
  let queue = new Map();
  let queued = 0;
  let timer = null;
  let running = null;
  let lastWarningAt = 0;

  const report = err => {
    if (Date.now() - lastWarningAt < 60000) return;
    lastWarningAt = Date.now();
    warn(`Could not write debug logs: ${err.message}`);
  };

  async function rotate(filePath, keep) {
    await fs.promises.rm(keep > 0 ? `${filePath}.${keep}` : filePath, { force: true });
    for (let index = keep - 1; index >= 0; index -= 1) {
      const source = index ? `${filePath}.${index}` : filePath;
      await fs.promises.rename(source, `${filePath}.${index + 1}`).catch(err => { if (err.code !== "ENOENT") throw err; });
    }
  }

  async function writeBatch(fileName, lines) {
    const { maxBytes, keep } = limits();
    const filePath = path.join(directory, fileName);
    await fs.promises.mkdir(directory, { recursive: true });
    let size = await fs.promises.stat(filePath).then(stat => stat.size, () => 0);
    let text = "";
    // One batch can be larger than a whole file, so check the limit for every line.
    for (const line of lines) {
      const lineSize = Buffer.byteLength(line);
      if (size && size + lineSize > maxBytes) {
        if (text) await fs.promises.appendFile(filePath, text, "utf8");
        await rotate(filePath, keep);
        text = "";
        size = 0;
      }
      text += line;
      size += lineSize;
    }
    await fs.promises.appendFile(filePath, text, "utf8");
  }

  function takeQueue() {
    const batch = queue;
    queue = new Map();
    queued = 0;
    return batch;
  }

  async function flush() {
    clearTimeout(timer);
    timer = null;
    while (running) await running;
    if (!queue.size) return;
    running = (async () => {
      for (const [fileName, lines] of takeQueue()) await writeBatch(fileName, lines).catch(report);
    })();
    await running;
    running = null;
  }

  return {
    append(fileName, entry) {
      // A blocked disk must not fill the memory.
      if (queued >= 5000) return;
      if (!queue.has(fileName)) queue.set(fileName, []);
      queue.get(fileName).push(JSON.stringify(entry) + os.EOL);
      queued += 1;
      if (!timer) {
        timer = setTimeout(() => { flush().catch(report); }, delayMs);
        timer.unref();
      }
    },
    flush,
    // Finishes the running write and the queue, but never keeps a hanging disk from closing the server.
    async close(timeoutMs = 1000) {
      let limit;
      await Promise.race([flush().catch(report), new Promise(resolve => { limit = setTimeout(resolve, timeoutMs); })]);
      clearTimeout(limit);
    },
    // Last resort for lines that are still queued when the process exits.
    flushSync() {
      try {
        if (queue.size) fs.mkdirSync(directory, { recursive: true });
        for (const [fileName, lines] of takeQueue()) fs.appendFileSync(path.join(directory, fileName), lines.join(""), "utf8");
      } catch (err) { report(err); }
    }
  };
}

module.exports = { createLogWriter, isRoutineRequest };
