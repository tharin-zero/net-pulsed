const { requestOnce } = require('./requester');
const { discoverAdapters } = require('./adapters');
const { Logger } = require('./logger');
const fs = require('fs');
const path = require('path');

function formatDuration(ms) {
  if (ms == null || !Number.isFinite(ms)) return '-';
  if (ms < 1000) return `${ms.toFixed(0)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  const units = ['B','KB','MB','GB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 10 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

async function measureDownload({ url, localAddress, timeoutMs, durationMs = 5000, maxBytes = 20 * 1024 * 1024 }) {
  // Measures download throughput by reading response body for durationMs (or until maxBytes/end).
  return new Promise((resolve) => {
    const started = Date.now();
    let u;
    try { u = new URL(url); } catch (e) {
      resolve({ ok: false, error: `Invalid URL: ${e.message}` });
      return;
    }
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? require('https') : require('http');
    const port = u.port ? Number(u.port) : (isHttps ? 443 : 80);
    let bytes = 0;
    let socketLocalAddress = null;
    let socketLocalPort = null;
    let statusCode = null;
    let settled = false;
    const agent = new mod.Agent({ keepAlive: false, maxSockets: 1 });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { agent.destroy(); } catch {}
      resolve(result);
    };

    const req = mod.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port,
      path: u.pathname + u.search,
      method: 'GET',
      agent,
      timeout: timeoutMs,
      headers: { 'User-Agent': 'netpulsed/1.0 (+speedtest)', 'Accept': '*/*' },
      localAddress,
      family: 4,
      lookup: (hostname, opts, cb) => require('dns').lookup(hostname, { family: 4, all: false }, cb),
    }, (res) => {
      statusCode = res.statusCode || 0;
      res.on('data', (chunk) => {
        bytes += chunk.length;
        const elapsed = Date.now() - started;
        if (elapsed >= durationMs || bytes >= maxBytes) {
          try { req.destroy(); } catch {}
          try { res.destroy(); } catch {}
          const seconds = Math.max(0.001, elapsed / 1000);
          finish({
            ok: statusCode >= 200 && statusCode < 400,
            statusCode,
            bytes,
            seconds,
            bps: (bytes * 8) / seconds,
            socketLocalAddress,
            socketLocalPort,
            localAddress,
            url: u.toString(),
            note: bytes >= maxBytes ? 'max-bytes cap reached' : 'time cap reached',
          });
        }
      });
      res.on('end', () => {
        const elapsed = Date.now() - started;
        const seconds = Math.max(0.001, elapsed / 1000);
        finish({
          ok: statusCode >= 200 && statusCode < 400,
          statusCode,
          bytes,
          seconds,
          bps: (bytes * 8) / seconds,
          socketLocalAddress,
          socketLocalPort,
          localAddress,
          url: u.toString(),
          note: 'response ended',
        });
      });
    });

    req.on('socket', (socket) => {
      socket.on('connect', () => {
        socketLocalAddress = socket.localAddress || socketLocalAddress;
        socketLocalPort = socket.localPort || socketLocalPort;
      });
      if (socket.localAddress) {
        socketLocalAddress = socket.localAddress;
        socketLocalPort = socket.localPort || socketLocalPort;
      }
    });
    req.on('timeout', () => req.destroy(new Error(`Timeout after ${timeoutMs}ms`)));
    req.on('error', (err) => {
      const elapsed = Date.now() - started;
      const seconds = Math.max(0.001, elapsed / 1000);
      // If we already got some bytes before error (e.g. destroyed on cap), treat as success if we marked settled.
      finish({
        ok: false,
        error: err && err.message ? err.message : String(err),
        statusCode,
        bytes,
        seconds,
        bps: (bytes * 8) / seconds,
        socketLocalAddress,
        socketLocalPort,
        localAddress,
        url: u.toString(),
      });
    });
    req.end();
  });
}

async function runSpeedTests({ config, logger }) {
  const { adapters } = discoverAdapters();
  if (adapters.length === 0) {
    logger.warn('No active physical IPv4 adapters found for speed test.');
    return [];
  }
  // Use a real download endpoint for meaningful throughput measurement (configurable).
  // Default is Cloudflare's speed endpoint which supports range/size and is stable.
  const url = config.speedTestUrl || 'https://speed.cloudflare.com/__down?bytes=10000000';
  logger.info(`Starting manual speed test per connection`, { url, timeoutSeconds: config.timeoutSeconds, note: 'Download throughput measured per adapter for ~5s (capped at 25 MB).' });
  const results = [];
  for (const a of adapters) {
    logger.info(`Speed test: ${a.name} [${a.address}] starting...`);
    const r = await measureDownload({
      url,
      localAddress: a.address,
      timeoutMs: Math.max(config.timeoutSeconds * 1000, 10000),
      durationMs: 5000,
      maxBytes: 25 * 1024 * 1024,
    });
    const mbps = r.bps ? (r.bps / (1024 * 1024)) : 0;
    const line = {
      name: a.name,
      description: a.description || '',
      address: a.address,
      ok: r.ok,
      statusCode: r.statusCode || null,
      bytes: r.bytes || 0,
      seconds: r.seconds || 0,
      mbps: Number(mbps.toFixed(2)),
      socketLocalAddress: r.socketLocalAddress || null,
      error: r.error || null,
      note: r.note || null,
    };
    results.push(line);
    if (r.ok) {
      logger.info(`Speed test result: ${a.name} [${a.address}]`, { mbps: line.mbps, bytes: line.bytes, seconds: Number((r.seconds||0).toFixed(2)), statusCode: r.statusCode, socketLocalAddress: r.socketLocalAddress });
    } else {
      logger.warn(`Speed test failed: ${a.name} [${a.address}]`, { error: r.error, statusCode: r.statusCode, bytes: r.bytes, socketLocalAddress: r.socketLocalAddress });
    }
  }
  return results;
}

function printSpeedSummary(results) {
  if (!results.length) {
    console.log('No adapters to test.');
    return;
  }
  const header = ['Adapter', 'IP', 'Status', 'Mbps (down)', 'Bytes', 'Socket Local', 'Notes'];
  const rows = results.map(r => [
    r.name,
    r.address,
    r.ok ? `OK (${r.statusCode})` : `FAIL${r.statusCode ? ` (${r.statusCode})` : ''}`,
    r.ok ? r.mbps.toFixed(2) : '-',
    String(r.bytes),
    r.socketLocalAddress || '-',
    r.error || r.note || '',
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map(row => String(row[i]).length)));
  const fmt = (row) => row.map((cell, i) => String(cell).padEnd(widths[i])).join('  ');
  console.log('');
  console.log(fmt(header));
  console.log(widths.map(w => '-'.repeat(w)).join('  '));
  for (const row of rows) console.log(fmt(row));
  console.log('');
}

module.exports = { runSpeedTests, measureDownload, printSpeedSummary };
