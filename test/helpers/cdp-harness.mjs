import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export function findBrowserExecutable() {
  const candidates = [
    process.env.POLYGLOT_CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('Could not find Chrome or Edge executable for CDP tests.');
}

export async function startStaticServer(wwwDir) {
  const rootDir = path.resolve(wwwDir);
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    let relPath = decodeURIComponent(reqUrl.pathname);
    if (relPath === '/') relPath = '/index.html';
    const filePath = path.resolve(rootDir, `.${relPath}`);
    if (!filePath.startsWith(rootDir)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME_TYPES[ext] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  return {
    server,
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}

function waitForDevToolsPort(proc, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let stderrBuf = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`Timed out waiting for headless browser DevTools port. stderr:\n${stderrBuf}`));
    }, timeoutMs);

    const onData = chunk => {
      const text = chunk.toString('utf8');
      stderrBuf += text;
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderrBuf);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        proc.stderr.off('data', onData);
        resolve(Number(match[1]));
      }
    };

    proc.stderr.on('data', onData);
    proc.once('exit', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Browser exited early with code ${code}. stderr:\n${stderrBuf}`));
    });
  });
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        this.ws.removeEventListener('error', onErr);
        resolve();
      };
      const onErr = err => {
        this.ws.removeEventListener('open', onOpen);
        reject(err instanceof Error ? err : new Error('CDP WebSocket connection failed'));
      };
      this.ws.addEventListener('open', onOpen, { once: true });
      this.ws.addEventListener('error', onErr, { once: true });
    });

    this.ws.addEventListener('message', event => {
      const msg = JSON.parse(typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`CDP ${entry.method} failed: ${msg.error.message}`));
        } else {
          entry.resolve(msg.result || {});
        }
        return;
      }
      if (msg.method) {
        const handlers = this.listeners.get(msg.method);
        if (handlers) {
          for (const fn of [...handlers]) {
            fn(msg.params || {});
          }
        }
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method)?.delete(fn);
  }

  send(method, params = {}, timeoutMs = 15000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('CDP client closed'));
    }
    this.pending.clear();
    try { this.ws.close(); } catch {}
  }
}

export async function launchCdpSession({ wwwDir, initScripts = [] } = {}) {
  const staticServer = await startStaticServer(wwwDir || path.resolve(import.meta.dirname, '../../www'));
  const browserExe = findBrowserExecutable();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polyglot-cdp-'));

  const proc = spawn(
    browserExe,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );

  let client;
  try {
    const port = await waitForDevToolsPort(proc);
    const listRes = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = await listRes.json();
    let pageTarget = targets.find(t => t.type === 'page');
    if (!pageTarget) {
      const created = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
      pageTarget = await created.json();
    }
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error('Could not obtain CDP page WebSocket URL.');
    }

    client = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await client.connect();

    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('DOM.enable');

    const consoleErrors = [];
    const pageErrors = [];
    client.on('Runtime.consoleAPICalled', params => {
      if (params.type === 'error') {
        const text = (params.args || [])
          .map(a => a.value ?? a.description ?? '')
          .join(' ')
          .trim();
        consoleErrors.push(text || 'console.error');
      }
    });
    client.on('Runtime.exceptionThrown', params => {
      const desc = params.exceptionDetails?.exception?.description
        || params.exceptionDetails?.text
        || 'Uncaught exception';
      pageErrors.push(desc);
    });

    for (const source of initScripts) {
      await client.send('Page.addScriptToEvaluateOnNewDocument', { source });
    }

    let fetchHandler = null;
    client.on('Fetch.requestPaused', async params => {
      const { requestId, request } = params;
      if (!fetchHandler) {
        await client.send('Fetch.continueRequest', { requestId }).catch(() => {});
        return;
      }
      try {
        const result = await fetchHandler({ requestId, request });
        if (result && typeof result === 'object' && 'status' in result) {
          const headersObj = result.headers || { 'content-type': 'application/json' };
          const responseHeaders = Object.entries(headersObj).map(([name, value]) => ({
            name,
            value: String(value),
          }));
          const bodyText = typeof result.body === 'string'
            ? result.body
            : result.body !== undefined
              ? JSON.stringify(result.body)
              : '';
          await client.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: result.status,
            responseHeaders,
            body: Buffer.from(bodyText, 'utf8').toString('base64'),
          });
        } else if (result?.failReason) {
          await client.send('Fetch.failRequest', {
            requestId,
            errorReason: result.failReason,
          });
        } else {
          await client.send('Fetch.continueRequest', { requestId });
        }
      } catch {
        await client.send('Fetch.continueRequest', { requestId }).catch(() => {});
      }
    });

    const evalJs = async expression => {
      const res = await client.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed';
        throw new Error(`Browser eval error: ${msg}`);
      }
      return res.result?.value;
    };

    const waitFor = async (predicateExpr, timeoutMs = 8000, intervalMs = 40) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const ok = await evalJs(`Boolean((() => (${predicateExpr}))())`);
        if (ok) return true;
        await new Promise(r => setTimeout(r, intervalMs));
      }
      throw new Error(`Timed out waiting for: ${predicateExpr}`);
    };

    return {
      origin: staticServer.origin,
      client,
      consoleErrors,
      pageErrors,
      clearErrors() {
        consoleErrors.length = 0;
        pageErrors.length = 0;
      },
      async setFetchInterceptor(patterns, handler) {
        fetchHandler = handler;
        if (patterns && patterns.length) {
          await client.send('Fetch.enable', { patterns });
        } else {
          await client.send('Fetch.disable').catch(() => {});
        }
      },
      async addInitScript(source) {
        await client.send('Page.addScriptToEvaluateOnNewDocument', { source });
      },
      async navigate(url = staticServer.origin) {
        const loadDone = new Promise(resolve => {
          const off = client.on('Page.loadEventFired', () => {
            off();
            resolve();
          });
        });
        await client.send('Page.navigate', { url });
        await loadDone;
        await waitFor('document.readyState === "complete"');
      },
      async setViewport({ width, height, deviceScaleFactor = 3, mobile = true }) {
        await client.send('Emulation.setDeviceMetricsOverride', {
          width,
          height,
          deviceScaleFactor,
          mobile,
        });
      },
      eval: evalJs,
      waitFor,
      async click(selector) {
        await evalJs(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
          el.click();
        })()`);
      },
      async type(selector, value) {
        await evalJs(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
          el.focus();
          el.value = ${JSON.stringify(value)};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
      },
      async select(selector, value) {
        await evalJs(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) throw new Error('Element not found: ' + ${JSON.stringify(selector)});
          el.value = ${JSON.stringify(value)};
          el.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
      },
      async close() {
        client.close();
        if (process.platform === 'win32' && proc.pid) {
          try {
            spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
          } catch {}
        } else {
          try { proc.kill('SIGTERM'); } catch {}
        }
        await new Promise(resolve => {
          const t = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch {}
            resolve();
          }, 1500);
          proc.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        });
        await staticServer.close();
        try {
          fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch {}
      },
    };
  } catch (error) {
    client?.close();
    try { proc.kill('SIGKILL'); } catch {}
    await staticServer.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
    throw error;
  }
}
