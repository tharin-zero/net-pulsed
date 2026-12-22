const { requestOnce } = require('./requester');
const { discoverAdapters } = require('./adapters');

function extractJsonObject(text) {
  // try to find a JSON object in the body
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

async function verifyRouting({ config, logger }) {
  const { adapters } = discoverAdapters();
  if (adapters.length === 0) {
    logger.warn('No active physical IPv4 adapters found for verification.');
    return { ok: false, results: [], conclusion: 'No adapters found.' };
  }

  // Use multiple echo endpoints for confidence. We prefer JSON endpoints.
  const endpoints = [
    { name: 'api.ipify.org', url: 'https://api.ipify.org?format=json', parse: (body) => { const j = extractJsonObject(body); return j && (j.ip || j.query || j.origin) || null; } },
    { name: 'ifconfig.me', url: 'https://ifconfig.me/all.json', parse: (body) => { const j = extractJsonObject(body); return j && (j.ip_addr || j.ip || j.query) || null; } },
    { name: 'icanhazip', url: 'https://ipv4.icanhazip.com/', parse: (body) => { const t = String(body||'').trim(); return /^\d+\.\d+\.\d+\.\d+$/.test(t) ? t : null; } },
  ];

  logger.info('Verifying per-adapter routing (this checks which public IP the server sees for each bound request)...', {
    endpoints: endpoints.map(e => e.url),
    note: 'A bound local socket address proves the bind. Matching/different public IPs show how the OS/NAT routes that traffic.',
  });

  const results = [];
  for (const a of adapters) {
    const adapterResult = { name: a.name, description: a.description || '', localAddress: a.address, checks: [], publicIps: [] };
    for (const ep of endpoints) {
      const r = await requestOnce({
        url: ep.url,
        localAddress: a.address,
        timeoutMs: Math.max(config.timeoutSeconds * 1000, 10000),
        method: 'GET',
        headers: { 'Accept': 'application/json,text/plain,*/*' },
        maxBodyBytes: 64 * 1024,
      });
      let publicIp = null;
      if (r.ok) publicIp = ep.parse(r.body || '');
      const check = {
        endpoint: ep.name,
        url: ep.url,
        ok: r.ok,
        httpStatus: r.statusCode || null,
        publicIp,
        socketLocalAddress: r.socketLocalAddress || null,
        socketLocalPort: r.socketLocalPort || null,
        error: r.error || null,
        latencyMs: r.latencyMs ?? null,
      };
      adapterResult.checks.push(check);
      if (publicIp) adapterResult.publicIps.push(publicIp);
      logger.info(`Verify ${a.name} [${a.address}] via ${ep.name}`, check);
    }
    // pick the most common public IP
    const freq = new Map();
    for (const ip of adapterResult.publicIps) freq.set(ip, (freq.get(ip) || 0) + 1);
    let bestIp = null; let bestN = 0;
    for (const [ip, n] of freq) { if (n > bestN) { bestIp = ip; bestN = n; } }
    adapterResult.publicIp = bestIp;
    adapterResult.allBound = adapterResult.checks.length > 0 && adapterResult.checks.every(c => c.socketLocalAddress === a.address);
    results.push(adapterResult);
  }

  // Conclusion
  const boundAll = results.every(r => r.allBound);
  const publicIps = results.map(r => r.publicIp).filter(Boolean);
  const uniquePublic = Array.from(new Set(publicIps));
  let conclusion = '';
  if (!boundAll) {
    conclusion = 'WARNING: At least one request did not bind to the expected local address. Binding may not be working on this system.';
  } else if (publicIps.length < results.length) {
    conclusion = 'Socket binding was confirmed for all adapters, but one or more public-IP checks failed, so routing separation could not be fully confirmed from the server side.';
  } else if (uniquePublic.length === results.length) {
    conclusion = 'PASS: Each adapter bound to its own local IP and each was seen as a different public IP by the echo servers. Requests are leaving via different external routes/NATs.';
  } else if (uniquePublic.length === 1) {
    conclusion = 'MIXED: Each adapter bound to its own local IP, but the echo servers saw the SAME public IP for all of them. This means the OS/NAT is likely egressing them through the same upstream route despite the local bind. The tool still sends/binds per adapter, but true per-connection internet egress is NOT separated on this machine/network.';
  } else {
    conclusion = 'PARTIAL: Socket binding was confirmed, but public IPs are only partially distinct. Some adapters may share an upstream route/NAT.';
  }

  logger.info('Routing verification conclusion', { conclusion, uniquePublicIps: uniquePublic });

  return { ok: boundAll && uniquePublic.length === results.length && publicIps.length === results.length, boundAll, uniquePublicIps: uniquePublic, results, conclusion };
}

function printVerifySummary(report) {
  console.log('');
  console.log('Per-connection routing verification');
  console.log('-----------------------------------');
  for (const r of report.results) {
    console.log(`- ${r.name} [${r.localAddress}]${r.description ? ` (${r.description})` : ''}`);
    console.log(`  public IP (consensus): ${r.publicIp || '(unknown)'}`);
    console.log(`  socket bound as expected: ${r.allBound ? 'yes' : 'NO'}`);
    for (const c of r.checks) {
      const status = c.ok ? `HTTP ${c.httpStatus}` : `ERR`;
      const extra = c.ok ? `publicIp=${c.publicIp || '(unparsed)'}` : `error=${c.error}`;
      console.log(`    ${c.endpoint}: ${status} socket=${c.socketLocalAddress || '-'}:${c.socketLocalPort || '-'} ${extra}`);
    }
  }
  console.log('');
  console.log('Conclusion: ' + report.conclusion);
  console.log('');
}

module.exports = { verifyRouting, printVerifySummary };
