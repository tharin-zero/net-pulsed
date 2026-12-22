const http = require('http');
const https = require('https');
const { URL } = require('url');
const net = require('net');

function makeAgent(protocol, localAddress) {
  const mod = protocol === 'https:' ? https : http;
  // We create a dedicated agent per request/run so we don't reuse sockets across adapters.
  return new mod.Agent({
    keepAlive: false,
    maxSockets: 1,
  });
}

function requestOnce({ url, localAddress, timeoutMs, method = 'GET', headers = {}, maxBodyBytes = 1024 * 64 }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      resolve({ ok: false, error: `Invalid URL: ${e.message}`, url, localAddress, latencyMs: Date.now() - started });
      return;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      resolve({ ok: false, error: `Unsupported protocol: ${u.protocol}`, url, localAddress, latencyMs: Date.now() - started });
      return;
    }

    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    const port = u.port ? Number(u.port) : (isHttps ? 443 : 80);

    let socketLocalAddress = null;
    let socketLocalPort = null;
    let settled = false;
    let bytesRead = 0;
    let body = '';

    const agent = new mod.Agent({ keepAlive: false, maxSockets: 1 });

    const options = {
      protocol: u.protocol,
      hostname: u.hostname,
      port,
      path: u.pathname + u.search,
      method,
      agent,
      timeout: timeoutMs,
      headers: {
        'User-Agent': 'netpulsed/1.0 (+keepalive)',
        'Accept': '*/*',
        ...headers,
      },
      // Bind to the specific local IPv4 address for this adapter.
      localAddress,
      family: 4,
      // Also enforce via lookup for robustness.
      lookup: (hostname, opts, cb) => {
        // dns.lookup default behavior; force IPv4
        const dns = require('dns');
        return dns.lookup(hostname, { family: 4, all: false }, cb);
      },
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { agent.destroy(); } catch {}
      resolve(result);
    };

    const req = mod.request(options, (res) => {
      res.on('data', (chunk) => {
        bytesRead += chunk.length;
        if (body.length < maxBodyBytes) {
          const remaining = maxBodyBytes - body.length;
          body += chunk.toString('utf8', 0, Math.min(chunk.length, remaining));
        }
      });
      res.on('end', () => {
        const latencyMs = Date.now() - started;
        const statusCode = res.statusCode || 0;
        // Treat 2xx/3xx as success (keepalive target may redirect)
        const ok = statusCode >= 200 && statusCode < 400;
        finish({
          ok,
          statusCode,
          statusMessage: res.statusMessage || '',
          latencyMs,
          bytesRead,
          body: body.slice(0, maxBodyBytes),
          localAddress,
          socketLocalAddress,
          socketLocalPort,
          remoteAddress: res.socket ? res.socket.remoteAddress : null,
          url: u.toString(),
          error: ok ? null : `HTTP ${statusCode} ${res.statusMessage || ''}`.trim(),
        });
      });
    });

    req.on('socket', (socket) => {
      socket.on('connect', () => {
        socketLocalAddress = socket.localAddress || null;
        socketLocalPort = socket.localPort || null;
      });
      // In some cases connect event timing differs; also capture early.
      if (socket.localAddress) {
        socketLocalAddress = socket.localAddress;
        socketLocalPort = socket.localPort || null;
      }
    });

    req.on('timeout', () => {
      const latencyMs = Date.now() - started;
      req.destroy(new Error(`Timeout after ${timeoutMs}ms`));
      // 'error' will handle finish
    });

    req.on('error', (err) => {
      const latencyMs = Date.now() - started;
      finish({
        ok: false,
        error: err && err.message ? err.message : String(err),
        code: err && err.code ? err.code : null,
        latencyMs,
        bytesRead,
        localAddress,
        socketLocalAddress,
        socketLocalPort,
        url: u.toString(),
      });
    });

    // No body for GET keepalive
    req.end();
  });
}

module.exports = { requestOnce };
