import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Duplex, PassThrough } from 'node:stream';
import type { BatonPassBackend, L4SeatGrant, M1McpToolName } from '@batonpass/protocol';
import {
  L4GateServer,
  isClashFakeIp,
  isClashTunAssignableFakeIpv4,
  isPrivateOrReservedHost,
  matchesAllowedHost,
  performHttpConnectHandshake,
  performSocks5hHandshake,
  sanitizeHttpProxyTargetUrl,
} from '../src/l4-gate-worker.js';
import {
  BatonPassIpcClient,
  BatonPassIpcServer,
  M1_MCP_TOOLS,
  createBatonPassMcpServer,
} from '../src/mcp-server.js';

function createDuplexPair(): { client: Duplex; server: Duplex } {
  const c2s = new PassThrough();
  const s2c = new PassThrough();
  const makeSide = (readable: PassThrough, writable: PassThrough) =>
    new Duplex({
      read() {
        const chunk = readable.read();
        if (chunk !== null) {
          this.push(chunk);
        } else {
          readable.once('readable', () => {
            const c = readable.read();
            if (c !== null) this.push(c);
          });
        }
      },
      write(chunk, enc, cb) {
        writable.write(chunk, enc, cb);
      },
      final(cb) {
        writable.end(cb);
      },
    });
  const client = makeSide(s2c, c2s);
  const server = makeSide(c2s, s2c);
  s2c.on('end', () => client.push(null));
  c2s.on('end', () => server.push(null));
  return { client, server };
}

describe('L4GateServer pure access policy (sandbox-safe unit tests)', () => {
  it('enforces per-seat Proxy-Authorization, allowlist, self-loop, Clash 198.18/15, and private/loopback denial', () => {
    const gate = new L4GateServer({ listenHost: '127.0.0.1', listenPort: 45123 });
    const token = 'secret-seat-tok';
    const basicAuth = 'Basic ' + Buffer.from(`seat-1:${token}`).toString('base64');
    const bearerAuth = `Bearer seat-1:${token}`;
    const badAuth = 'Basic ' + Buffer.from('seat-1:wrong').toString('base64');

    gate.grantSeat({
      seatId: 'seat-1',
      seatInstanceId: 'inst-1',
      proxyToken: token,
      policyVersion: 'quote-demo-v1',
      allowedTargets: [
        { host: '127.0.0.1', port: 4100, protocols: ['http'] },
      ],
    });

    // Missing / wrong auth -> 407
    assert.equal(
      gate.evaluateAccess({ protocol: 'http', targetHost: '127.0.0.1', targetPort: 4100 }).status,
      407,
    );
    assert.equal(
      gate.evaluateAccess({ authHeader: badAuth, protocol: 'http', targetHost: '127.0.0.1', targetPort: 4100 }).status,
      407,
    );

    // Allowlisted controlled quote port on HTTP -> 200 (Basic & Bearer)
    assert.deepEqual(
      gate.evaluateAccess({ authHeader: basicAuth, protocol: 'http', targetHost: '127.0.0.1', targetPort: 4100 }),
      { status: 200, seatId: 'seat-1', reason: 'allowlisted' },
    );
    assert.equal(
      gate.evaluateAccess({ authHeader: bearerAuth, protocol: 'http', targetHost: '127.0.0.1', targetPort: 4100 }).status,
      200,
    );

    // Wrong protocol (CONNECT on HTTP-only target) -> 403
    assert.equal(
      gate.evaluateAccess({ authHeader: basicAuth, protocol: 'connect', targetHost: '127.0.0.1', targetPort: 4100 }).status,
      403,
    );

    // Self-loop to proxy listen port -> 403 self_loop_denied (even if someone tried to allow it!)
    gate.grantSeat({
      seatId: 'seat-self',
      seatInstanceId: 'inst-s',
      proxyToken: 'tok-s',
      policyVersion: 'v1',
      allowedTargets: [{ host: '127.0.0.1', port: 45123, protocols: ['http', 'connect'] }],
    });
    const selfAuth = 'Basic ' + Buffer.from('seat-self:tok-s').toString('base64');
    assert.deepEqual(
      gate.evaluateAccess({ authHeader: selfAuth, protocol: 'http', targetHost: '127.0.0.1', targetPort: 45123 }),
      { status: 403, seatId: 'seat-self', reason: 'self_loop_denied' },
    );

    // Clash fake-IP 198.18.0.0/15 (IPv4, dotted IPv4-mapped IPv6, AND URL-normalized hex IPv4-mapped IPv6!)
    for (const ip of [
      '198.18.0.1',
      '198.18.0.2',
      '198.19.255.254',
      '::ffff:198.18.0.1',
      '::ffff:c612:1',
      '[::ffff:c612:1]',
      '0:0:0:0:0:ffff:c612:0001',
      '64:ff9b::c612:1',
    ]) {
      assert.equal(isClashFakeIp(ip), true, `Expected isClashFakeIp(${ip})=true`);
      assert.deepEqual(
        gate.evaluateAccess({ authHeader: basicAuth, protocol: 'http', targetHost: ip, targetPort: 80 }),
        { status: 403, seatId: 'seat-1', reason: 'clash_fake_ip_denied' },
      );
    }

    // Expanded IPv6 loopback self-loop (`0:0:0:0:0:0:0:1`) and hex mapped loopback (`::ffff:7f00:1`)
    for (const selfHost of ['0:0:0:0:0:0:0:1', '[0:0:0:0:0:0:0:1]', '::ffff:7f00:1', 'sub.localhost', 'localhost..']) {
      assert.deepEqual(
        gate.evaluateAccess({ authHeader: selfAuth, protocol: 'connect', targetHost: selfHost, targetPort: 45123 }),
        { status: 403, seatId: 'seat-self', reason: 'self_loop_denied' },
      );
    }

    // Reserved Clash proxy/controller loopback ports (7890/9090) -> unconditionally 403 upstream_proxy_direct_denied
    for (const [host, port] of [
      ['127.0.0.1', 7890],
      ['127.0.0.1', 9090],
      ['localhost', 7890],
      ['sub.localhost', 7890],
      ['localhost..', 7890],
      ['[::1]', 7890],
      ['0:0:0:0:0:0:0:1', 7890],
      ['::ffff:7f00:1', 7890],
      ['0.0.0.0', 7890],
    ] as const) {
      assert.equal(isPrivateOrReservedHost(host), true, `Expected isPrivateOrReservedHost(${host})=true`);
      const r = gate.evaluateAccess({ authHeader: basicAuth, protocol: 'http', targetHost: host, targetPort: port });
      assert.equal(r.status, 403, `Expected 403 for ${host}:${port}`);
      assert.equal(r.reason, 'upstream_proxy_direct_denied');
    }

    // Other unlisted private/loopback hosts -> 403 private_or_loopback_denied
    for (const [host, port] of [
      ['127.0.0.1', 8080],
      ['::ffff:a00:1', 80],
      ['::ffff:ac10:1', 443],
      ['::ffff:c0a8:101', 80],
      ['10.0.0.1', 80],
      ['172.16.0.1', 443],
      ['192.168.1.1', 80],
      ['169.254.169.254', 80],
      ['100.64.0.1', 80],
    ] as const) {
      assert.equal(isPrivateOrReservedHost(host), true, `Expected isPrivateOrReservedHost(${host})=true`);
      const r = gate.evaluateAccess({ authHeader: basicAuth, protocol: 'http', targetHost: host, targetPort: port });
      assert.equal(r.status, 403, `Expected 403 for ${host}:${port}`);
      assert.equal(r.reason, 'private_or_loopback_denied');
    }

    // Host header mismatch on HTTP proxy -> 400
    assert.deepEqual(
      gate.evaluateAccess({
        authHeader: basicAuth,
        protocol: 'http',
        targetHost: '127.0.0.1',
        targetPort: 4100,
        hostHeader: 'evil.example.com',
      }),
      { status: 400, seatId: 'seat-1', reason: 'host_header_mismatch' },
    );

    assert.deepEqual(
      gate.evaluateAccess({ authHeader: basicAuth, protocol: 'http', targetHost: 'example.com', targetPort: 80 }),
      { status: 403, seatId: 'seat-1', reason: 'host_not_in_allowlist' },
    );

    // After revokeSeat -> 407
    gate.revokeSeat('seat-1');
    assert.equal(
      gate.evaluateAccess({ authHeader: basicAuth, protocol: 'http', targetHost: '127.0.0.1', targetPort: 4100 }).status,
      407,
    );
  });

  it('supports strict wildcard host grants and rejects wildcard bypasses and invalid patterns', () => {
    assert.equal(matchesAllowedHost('api.github.com', '*.github.com'), true);
    assert.equal(matchesAllowedHost('evilgithub.com', '*.github.com'), false);
    assert.equal(matchesAllowedHost('github.com.evil.com', '*.github.com'), false);
    assert.equal(matchesAllowedHost('github.com', '*.github.com'), false);
    assert.equal(matchesAllowedHost('a..github.com', '*.github.com'), false);

    const gate = new L4GateServer({ listenHost: '127.0.0.1', listenPort: 45124 });
    const auth = 'Basic ' + Buffer.from('seat-w:tok-w').toString('base64');

    // Invalid wildcard grants must be rejected at grantSeat time
    for (const bad of ['*', '*.com', '*github.com', 'api.*.com', '*.127.0.0.1']) {
      assert.throws(() => {
        gate.grantSeat({
          seatId: 'seat-bad',
          seatInstanceId: 'inst-bad',
          proxyToken: 'tok-bad',
          policyVersion: 'v1',
          allowedTargets: [{ host: bad, port: 443, protocols: ['connect'] }],
        });
      }, /Invalid L4 allowlist host pattern/);
    }

    gate.grantSeat({
      seatId: 'seat-w',
      seatInstanceId: 'inst-w',
      proxyToken: 'tok-w',
      policyVersion: 'real-web-v1',
      allowedTargets: [
        { host: 'github.com', port: 443, protocols: ['connect'] },
        { host: '*.githubusercontent.com', port: 443, protocols: ['connect'] },
        { host: '*.notion.site', port: 443, protocols: ['connect'] },
      ],
    });

    assert.equal(
      gate.evaluateAccess({ authHeader: auth, protocol: 'connect', targetHost: 'raw.githubusercontent.com', targetPort: 443 }).status,
      200,
    );
    assert.equal(
      gate.evaluateAccess({ authHeader: auth, protocol: 'connect', targetHost: 'a.b.notion.site', targetPort: 443 }).status,
      200,
    );

    for (const bypass of [
      'githubusercontent.com',
      'evilgithubusercontent.com',
      'githubusercontent.com.evil.com',
      '.githubusercontent.com',
      'a..githubusercontent.com',
      'evilgithub.com',
      'github.com.evil.com',
    ]) {
      assert.equal(
        gate.evaluateAccess({ authHeader: auth, protocol: 'connect', targetHost: bypass, targetPort: 443 }).status,
        403,
        `Expected 403 for wildcard bypass "${bypass}"`,
      );
    }
  });

  it('separates Clash TUN DNS-resolved 198.18 exemption from raw 198.18 IP denial and blocks direct upstream proxy access', () => {
    const gate = new L4GateServer({
      listenHost: '127.0.0.1',
      listenPort: 45125,
      upstreamProxy: { mode: 'direct', allowClashTunResolvedFakeIp: true },
    });
    const grant: L4SeatGrant = {
      seatId: 'seat-tun',
      seatInstanceId: 'inst-tun',
      proxyToken: 'tok-tun',
      policyVersion: 'real-web-v1',
      allowedTargets: [
        { host: 'github.com', port: 443, protocols: ['connect'] },
        { host: '*.notion.site', port: 443, protocols: ['connect'] },
        // Even if misconfigured with 198.18 or 127.0.0.1:7890, evaluateTarget MUST still refuse them!
        { host: '198.18.0.5', port: 443, protocols: ['connect'] },
        { host: '127.0.0.1', port: 7890, protocols: ['http', 'connect'] },
        { host: '127.0.0.1', port: 9090, protocols: ['http', 'connect'] },
      ],
    };
    gate.grantSeat(grant);
    const auth = 'Basic ' + Buffer.from('seat-tun:tok-tun').toString('base64');

    // 1. Raw 198.18.x.x / IPv6-mapped from seat is ALWAYS 403 clash_fake_ip_denied even with allowClashTunResolvedFakeIp=true
    for (const rawFakeIp of ['198.18.0.5', '198.19.10.2', '::ffff:c612:5', '64:ff9b::c612:5']) {
      assert.deepEqual(
        gate.evaluateAccess({ authHeader: auth, protocol: 'connect', targetHost: rawFakeIp, targetPort: 443 }),
        { status: 403, seatId: 'seat-tun', reason: 'clash_fake_ip_denied' },
      );
    }

    // 2. Direct seat dial to 127.0.0.1:7890 / 9090 is ALWAYS 403 upstream_proxy_direct_denied even if listed in grant
    for (const port of [7890, 9090]) {
      assert.deepEqual(
        gate.evaluateAccess({ authHeader: auth, protocol: 'connect', targetHost: '127.0.0.1', targetPort: port }),
        { status: 403, seatId: 'seat-tun', reason: 'upstream_proxy_direct_denied' },
      );
    }

    // 3. DNS-resolved assignable pure IPv4 fake-IPs (198.18.0.2–198.19.255.254) for allowlisted hostnames ARE allowed
    for (const okFakeIp of ['198.18.0.2', '198.18.0.5', '198.19.255.254']) {
      assert.equal(isClashTunAssignableFakeIpv4(okFakeIp), true);
      assert.deepEqual(
        gate.evaluateResolvedIpForHostname(grant, 'connect', 'github.com', okFakeIp, 443),
        { allowed: true, reason: 'clash_tun_resolved_fake_ip_allowed' },
      );
      assert.deepEqual(
        gate.evaluateResolvedIpForHostname(grant, 'connect', 'foo.notion.site', okFakeIp, 443),
        { allowed: true, reason: 'clash_tun_resolved_fake_ip_allowed' },
      );
    }

    // 3b. Local utun gateway 198.18.0.1, network 198.18.0.0, broadcast 198.19.255.255, and IPv6-mapped/NAT64 forms MUST BE DENIED!
    for (const blockedTunIp of [
      '198.18.0.0',
      '198.18.0.1',
      '198.19.255.255',
      '::ffff:198.18.0.5',
      '::ffff:c612:5',
      '64:ff9b::c612:5',
    ]) {
      assert.equal(isClashTunAssignableFakeIpv4(blockedTunIp), false, `Expected isClashTunAssignableFakeIpv4(${blockedTunIp})=false`);
      assert.deepEqual(
        gate.evaluateResolvedIpForHostname(grant, 'connect', 'foo.notion.site', blockedTunIp, 443),
        { allowed: false, reason: 'dns_rebinding_clash_fake_ip_denied' },
      );
    }

    // 3c. HTTP proxy target URL sanitization rejects userinfo and strips fragments
    assert.deepEqual(sanitizeHttpProxyTargetUrl('http://evil@github.com/foo#bar'), {
      ok: false,
      status: 400,
      reason: 'url_userinfo_denied',
    });
    assert.deepEqual(sanitizeHttpProxyTargetUrl('http://user:pass@github.com/'), {
      ok: false,
      status: 400,
      reason: 'url_userinfo_denied',
    });
    const cleanTarget = sanitizeHttpProxyTargetUrl('http://github.com/octocat?tab=1#secret');
    assert.equal(cleanTarget.ok, true);
    if (cleanTarget.ok) {
      assert.equal(cleanTarget.upstreamAbsoluteUri, 'http://github.com/octocat?tab=1');
    }

    // 4. DNS-resolved 198.18.0.5 for NON-allowlisted hostname or IP literal is STILL denied
    assert.equal(
      gate.evaluateResolvedIpForHostname(grant, 'connect', 'evil.com', '198.18.0.5', 443).allowed,
      false,
    );
    assert.equal(
      gate.evaluateResolvedIpForHostname(grant, 'connect', '198.18.0.5', '198.18.0.5', 443).allowed,
      false,
    );

    // 5. DNS rebinding to non-198.18 private/loopback IP (127.0.0.1, 10.0.0.1, 169.254.169.254) is STILL denied!
    for (const privIp of ['127.0.0.1', '::1', '10.0.0.1', '169.254.169.254']) {
      assert.deepEqual(
        gate.evaluateResolvedIpForHostname(grant, 'connect', 'github.com', privIp, 443),
        { allowed: false, reason: 'dns_rebinding_private_denied' },
      );
    }
    assert.deepEqual(
      gate.evaluateResolvedIpForHostname(grant, 'connect', 'github.com', '127.0.0.1', 7890),
      { allowed: false, reason: 'dns_rebinding_upstream_proxy_denied' },
    );

    // 6. When allowClashTunResolvedFakeIp=false (or switched to http/socks5h mode), resolved 198.18 is DENIED
    gate.setUpstreamProxy({ mode: 'direct', allowClashTunResolvedFakeIp: false });
    assert.deepEqual(
      gate.evaluateResolvedIpForHostname(grant, 'connect', 'github.com', '198.18.0.5', 443),
      { allowed: false, reason: 'dns_rebinding_clash_fake_ip_denied' },
    );

    // 7. Custom upstream proxy port (e.g. 127.0.0.1:8888) is also blocked from direct seat access
    gate.setUpstreamProxy({ mode: 'socks5h', host: '127.0.0.1', port: 8888 });
    gate.grantSeat({
      ...grant,
      allowedTargets: [{ host: '127.0.0.1', port: 8888, protocols: ['connect'] }],
    });
    assert.deepEqual(
      gate.evaluateAccess({ authHeader: auth, protocol: 'connect', targetHost: 'localhost', targetPort: 8888 }),
      { status: 403, seatId: 'seat-tun', reason: 'upstream_proxy_direct_denied' },
    );
  });

  it('performs RFC 1928 SOCKS5H handshake with ATYP=0x03 (zero local DNS) and preserves leftover bytes', async () => {
    const { client, server } = createDuplexPair();
    const receivedChunks: Buffer[] = [];
    let stage = 0;

    server.on('data', (chunk: Buffer) => {
      receivedChunks.push(Buffer.from(chunk));
      const all = Buffer.concat(receivedChunks);
      if (stage === 0 && all.length >= 3) {
        // Expect client greeting [0x05, 0x01, 0x00]
        assert.deepEqual(all.subarray(0, 3), Buffer.from([0x05, 0x01, 0x00]));
        stage = 1;
        // Send method selection [0x05, 0x00] split into 1-byte chunks to test framing
        server.write(Buffer.from([0x05]));
        setImmediate(() => server.write(Buffer.from([0x00])));
      } else if (stage === 1 && all.length >= 3 + 4 + 1 + 'github.com'.length + 2) {
        const req = all.subarray(3);
        assert.equal(req[0], 0x05); // VER
        assert.equal(req[1], 0x01); // CMD=CONNECT
        assert.equal(req[2], 0x00); // RSV
        assert.equal(req[3], 0x03); // ATYP=DOMAINNAME (zero local DNS!)
        assert.equal(req[4], 'github.com'.length);
        assert.equal(req.subarray(5, 5 + 'github.com'.length).toString('ascii'), 'github.com');
        assert.equal(req.readUInt16BE(5 + 'github.com'.length), 443);
        stage = 2;
        // Reply with IPv4 BND.ADDR + trailing application bytes in same packet
        const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x1e, 0xd2]);
        const trailing = Buffer.from('TLS_HELLO');
        server.write(Buffer.concat([reply, trailing]));
      }
    });

    const res = await performSocks5hHandshake(client, 'github.com', 443, 5000);
    assert.equal(res.leftover.toString('utf8'), 'TLS_HELLO');

    // Verify non-zero REP rejection
    const pairFail = createDuplexPair();
    pairFail.server.on('data', (chunk: Buffer) => {
      if (chunk[0] === 0x05 && chunk.length === 3) {
        pairFail.server.write(Buffer.from([0x05, 0x00]));
      } else {
        pairFail.server.write(Buffer.from([0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      }
    });
    await assert.rejects(
      () => performSocks5hHandshake(pairFail.client, 'github.com', 443, 5000),
      /SOCKS5_CONNECT_FAILED:rep=0x4/,
    );
  });

  it('performs HTTP CONNECT upstream handshake without leaking Proxy-Authorization and preserves leftover bytes', async () => {
    const { client, server } = createDuplexPair();
    let reqCaptured = '';
    server.on('data', (chunk: Buffer) => {
      reqCaptured += chunk.toString('latin1');
      if (reqCaptured.includes('\r\n\r\n')) {
        assert.match(reqCaptured, /^CONNECT www\.figma\.com:443 HTTP\/1\.1\r\n/);
        assert.match(reqCaptured, /Host: www\.figma\.com:443\r\n/);
        assert.equal(/proxy-authorization/i.test(reqCaptured), false);
        server.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: test\r\n\r\nEXTRA');
      }
    });

    const res = await performHttpConnectHandshake(client, 'www.figma.com', 443, 5000);
    assert.equal(res.leftover.toString('utf8'), 'EXTRA');

    // Verify 403 upstream rejection
    const pairReject = createDuplexPair();
    pairReject.server.on('data', () => {
      pairReject.server.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    });
    await assert.rejects(
      () => performHttpConnectHandshake(pairReject.client, 'www.figma.com', 443, 5000),
      /UPSTREAM_CONNECT_FAILED:403/,
    );
  });

  it('defaults established CONNECT tunnel idle timeout to 300s (5 min) and enforces L4 deniedHosts carve-outs', () => {
    const gate = new L4GateServer({ listenHost: '127.0.0.1', listenPort: 45126 });
    assert.equal(gate.getTunnelIdleTimeoutMs(), 300_000);

    const customGate = new L4GateServer({ listenHost: '127.0.0.1', listenPort: 45127, tunnelIdleTimeoutMs: 600_000 });
    assert.equal(customGate.getTunnelIdleTimeoutMs(), 600_000);

    gate.grantSeat({
      seatId: 'seat-figma',
      seatInstanceId: 'inst-f',
      proxyToken: 'tok-f',
      policyVersion: 'real-web-v1',
      allowedTargets: [
        { host: 'figma.com', port: 443, protocols: ['connect'] },
        { host: '*.figma.com', port: 443, protocols: ['connect'] },
      ],
      deniedHosts: ['sprig.figma.com', 'marketing.figma.com'],
    });
    const auth = 'Basic ' + Buffer.from('seat-figma:tok-f').toString('base64');

    assert.equal(
      gate.evaluateAccess({ authHeader: auth, protocol: 'connect', targetHost: 'www.figma.com', targetPort: 443 }).status,
      200,
    );
    assert.equal(
      gate.evaluateAccess({ authHeader: auth, protocol: 'connect', targetHost: 'realtime.figma.com', targetPort: 443 }).status,
      200,
    );
    assert.deepEqual(
      gate.evaluateAccess({ authHeader: auth, protocol: 'connect', targetHost: 'sprig.figma.com', targetPort: 443 }),
      { status: 403, seatId: 'seat-figma', reason: 'host_explicitly_denied' },
    );
    assert.deepEqual(
      gate.evaluateAccess({ authHeader: auth, protocol: 'connect', targetHost: 'marketing.figma.com', targetPort: 443 }),
      { status: 403, seatId: 'seat-figma', reason: 'host_explicitly_denied' },
    );
  });

  it('enforces L4 allowPublicInternet (443/80 public DNS only) while blocking all IPs, private/loopback, 198.18, 7890/9090, and deniedHosts', () => {
    const gate = new L4GateServer({
      listenHost: '127.0.0.1',
      listenPort: 45128,
      upstreamProxy: { mode: 'direct', allowClashTunResolvedFakeIp: true },
    });
    const grant: L4SeatGrant = {
      seatId: 'seat-open',
      seatInstanceId: 'inst-open',
      proxyToken: 'tok-open',
      policyVersion: 'open-web-v1',
      allowPublicInternet: true,
      allowedTargets: [],
      deniedHosts: ['sprig.figma.com', 'marketing.figma.com'],
    };
    gate.grantSeat(grant);
    const auth = 'Basic ' + Buffer.from('seat-open:tok-open').toString('base64');

    // Public DNS hostnames on 443/80 allowed
    for (const [proto, host, port] of [
      ['connect', 'news.ycombinator.com', 443],
      ['connect', 'edge.token.awswaf.com', 443],
      ['http', 'example.org', 80],
      ['http', 'example.org', 443],
    ] as const) {
      assert.equal(
        gate.evaluateAccess({ authHeader: auth, protocol: proto, targetHost: host, targetPort: port }).status,
        200,
        `Expected 200 for open-web ${proto} ${host}:${port}`,
      );
    }

    // Non-standard ports blocked
    for (const [proto, host, port] of [
      ['connect', 'news.ycombinator.com', 80],
      ['connect', 'news.ycombinator.com', 22],
      ['connect', 'news.ycombinator.com', 8443],
      ['http', 'example.org', 8080],
    ] as const) {
      assert.deepEqual(
        gate.evaluateAccess({ authHeader: auth, protocol: proto, targetHost: host, targetPort: port }),
        { status: 403, seatId: 'seat-open', reason: 'port_not_allowed' },
      );
    }

    // All IP literals (public & private & Clash 198.18 & IPv6-mapped & NAT64 & numeric TLDs), local suffixes, 7890/9090, self-loop, and deniedHosts MUST be 403!
    for (const [host, port] of [
      ['1.1.1.1', 443],
      ['8.8.8.8', 443],
      ['127.0.0.1', 443],
      ['127.0.0.1', 45128],
      ['127.0.0.1', 7890],
      ['127.0.0.1', 9090],
      ['10.0.0.1', 443],
      ['169.254.169.254', 80],
      ['198.18.0.5', 443],
      ['::1', 443],
      ['::ffff:c612:5', 443],
      ['64:ff9b::c612:5', 443],
      ['127.1', 443],
      ['0177.0.0.1', 443],
      ['localhost', 443],
      ['sub.localhost', 443],
      ['printer.local', 443],
      ['corp.internal', 443],
      ['sprig.figma.com', 443],
      ['marketing.figma.com', 443],
    ] as const) {
      assert.equal(
        gate.evaluateAccess({ authHeader: auth, protocol: 'connect', targetHost: host, targetPort: port }).status,
        403,
        `Expected 403 for open-web blocked target ${host}:${port}`,
      );
    }

    // Direct Clash TUN DNS-resolved 198.18.0.42 works for arbitrary public hostname, still blocks 198.18.0.1, ::ffff:198.18.0.42, private IPs, and deniedHosts!
    assert.deepEqual(
      gate.evaluateResolvedIpForHostname(grant, 'connect', 'news.ycombinator.com', '198.18.0.42', 443),
      { allowed: true, reason: 'clash_tun_resolved_fake_ip_allowed' },
    );
    for (const badResolved of ['198.18.0.1', '198.18.0.0', '198.19.255.255', '::ffff:198.18.0.42', '127.0.0.1', '10.0.0.1', '169.254.169.254']) {
      assert.equal(
        gate.evaluateResolvedIpForHostname(grant, 'connect', 'news.ycombinator.com', badResolved, 443).allowed,
        false,
        `Expected DNS rebinding to ${badResolved} to be denied in open-web mode`,
      );
    }
    assert.equal(
      gate.evaluateResolvedIpForHostname(grant, 'connect', 'sprig.figma.com', '198.18.0.42', 443).allowed,
      false,
    );
  });
});

describe('BatonPassIpcServer pure RPC dispatch & MCP tool surface', () => {
  it('authenticates bearer token, blocks approve, strips policy_pack, and builds 15-tool MCP server', async () => {
    const opened: Array<{ principalId: string; params: unknown }> = [];
    const mockBackend: BatonPassBackend = {
      async seatList() { return { seats: [] }; },
      async seatOpen(principalId, params) {
        opened.push({ principalId, params });
        return {
          seat: {
            seatId: 'seat-1',
            seatInstanceId: 'inst-1',
            principalId,
            title: params.title ?? 'Quote',
            url: params.url ?? 'about:blank',
            policyVersion: 'quote-demo-v1',
            floor: {
              seatId: 'seat-1',
              seatInstanceId: 'inst-1',
              epoch: 1,
              globalFocusSeq: 0,
              docGen: 1,
              owner: 'AGENT',
              state: 'Agent',
              pendingDeltaVersion: null,
              ackedDeltaVersion: 0,
              canAgentObserve: true,
              canAgentAct: true,
              updatedAt: Date.now(),
            },
          },
        };
      },
      async seatClose(_p, params) {
        return {
          closed: true,
          seatId: params.seatId,
          cleanup: { storageCleared: true, cacheCleared: true, authCacheCleared: true, proxyRevoked: true, holdsCancelled: 0 },
        };
      },
      async observe() { throw new Error('unused'); },
      async act() { throw new Error('unused'); },
      async floorStatus() { throw new Error('unused'); },
      async floorWait() { throw new Error('unused'); },
      async floorAckDelta() { throw new Error('unused'); },
      async outboxList() { return { transactions: [] }; },
      async outboxGet() { return { transaction: null }; },
    };

    const server = new BatonPassIpcServer({ socketPath: '/tmp/unused.sock', backend: mockBackend });
    const token = server.issuePrincipalToken('agent-alpha');

    // Invalid token -> UNAUTHORIZED
    const rBad = await server.processRequest({
      jsonrpc: '2.0',
      id: 1,
      token: 'wrong-token',
      method: 'seat.list',
    });
    assert.equal(rBad.error?.data?.errorCode, 'UNAUTHORIZED');

    // Disallowed `approve` -> METHOD_NOT_ALLOWED
    const rApprove = await server.processRequest({
      jsonrpc: '2.0',
      id: 2,
      token,
      method: 'approve' as never,
      params: { txId: 'tx_1' },
    });
    assert.equal(rApprove.error?.data?.errorCode, 'METHOD_NOT_ALLOWED');

    // Valid `seat.open` strips policy_pack
    const rOpen = await server.processRequest({
      jsonrpc: '2.0',
      id: 3,
      token,
      method: 'seat.open',
      params: { url: 'http://127.0.0.1:4100/quote', policy_pack: 'allow-all-evil' },
    });
    assert.equal(rOpen.error, undefined);
    assert.equal(opened.length, 1);
    assert.equal(opened[0]?.principalId, 'agent-alpha');
    assert.deepEqual(opened[0]?.params, { url: 'http://127.0.0.1:4100/quote' });

    // Server-side Zod validation blocks non-http(s) URL in seat.open and malformed act params directly on UDS
    const rBadScheme = await server.processRequest({
      jsonrpc: '2.0',
      id: 4,
      token,
      method: 'seat.open',
      params: { url: 'file:///etc/passwd' },
    });
    assert.equal(rBadScheme.error?.data?.errorCode, 'INVALID_PARAMS');

    const rBadAct = await server.processRequest({
      jsonrpc: '2.0',
      id: 5,
      token,
      method: 'act',
      params: { seatId: 'seat-1', epoch: -1, idempotencyKey: 'k', action: { kind: 'click', x: 'NaN' } },
    });
    assert.equal(rBadAct.error?.data?.errorCode, 'INVALID_PARAMS');

    // MCP server creates cleanly & strictly exposes 15 M1+VM tools without `approve` or privileged VM admin methods
    const mcp = createBatonPassMcpServer(new BatonPassIpcClient({ socketPath: '/tmp/unused.sock', token }));
    assert.ok(mcp);
    assert.equal(M1_MCP_TOOLS.length, 15);
    assert.equal(M1_MCP_TOOLS.includes('approve' as never), false);
    assert.equal(M1_MCP_TOOLS.includes('vm.install' as never), false);
    assert.equal(M1_MCP_TOOLS.includes('vm.set_folders' as never), false);
    assert.equal(M1_MCP_TOOLS.includes('vm.send_clipboard' as never), false);
  });

  it('validates W3-W4 observe interactive channel and 5 new ActAction kinds on UDS RPC', async () => {
    const receivedActs: unknown[] = [];
    const receivedObserves: unknown[] = [];
    const mockBackend: BatonPassBackend = {
      async seatList() { return { seats: [] }; },
      async seatOpen() { throw new Error('unused'); },
      async seatClose() { throw new Error('unused'); },
      async observe(_p, params) {
        receivedObserves.push(params);
        return {
          seatId: params.seatId,
          epoch: 1,
          docGen: 1,
          url: 'https://github.com/octocat/Hello-World',
          title: 'Hello-World',
          interactive: {
            elements: [
              {
                ref: 'el_1',
                tag: 'a',
                role: 'link',
                text: 'Issues',
                selector: '#issues-tab',
                bbox: { x: 100, y: 50, w: 60, h: 30 },
                editable: false,
              },
            ],
            truncated: false,
            totalFound: 1,
          },
        };
      },
      async act(_p, params) {
        receivedActs.push(params.action);
        return { ok: true, epoch: params.epoch, docGen: 1 };
      },
      async floorStatus() { throw new Error('unused'); },
      async floorWait() { throw new Error('unused'); },
      async floorAckDelta() { throw new Error('unused'); },
      async outboxList() { return { transactions: [] }; },
      async outboxGet() { return { transaction: null }; },
    };

    const server = new BatonPassIpcServer({ socketPath: '/tmp/unused2.sock', backend: mockBackend });
    const token = server.issuePrincipalToken('agent-web');

    // observe with 'interactive'
    const obsRes = await server.processRequest({
      jsonrpc: '2.0',
      id: 10,
      token,
      method: 'observe',
      params: { seatId: 'seat-1', want: ['interactive', 'ax'] },
    });
    assert.equal(obsRes.error, undefined);
    assert.equal(receivedObserves.length, 1);

    // All 5 new valid ActAction kinds
    const validActions = [
      { kind: 'hover', x: 120, y: 240 },
      { kind: 'drag', fromX: 100, fromY: 100, toX: 400, toY: 300, steps: 12 },
      { kind: 'select_option', selector: '#sort-select', value: 'newest' },
      { kind: 'history', direction: 'back' },
      { kind: 'wait_for', selector: '.issue-list', timeoutMs: 5000 },
    ];
    for (let i = 0; i < validActions.length; i += 1) {
      const r = await server.processRequest({
        jsonrpc: '2.0',
        id: 20 + i,
        token,
        method: 'act',
        params: { seatId: 'seat-1', epoch: 1, idempotencyKey: `k-${i}`, action: validActions[i] },
      });
      assert.equal(r.error, undefined, `Expected valid action ${JSON.stringify(validActions[i])} to pass`);
    }
    assert.equal(receivedActs.length, 5);

    // Invalid variants must fail Zod validation with INVALID_PARAMS
    for (const badAction of [
      { kind: 'select_option', value: 'newest' },             // missing selector/stableKey
      { kind: 'wait_for', timeoutMs: 1000 },                  // missing selector/text
      { kind: 'drag', fromX: 0, fromY: 0, toX: 10, toY: 10, steps: 0 },
      { kind: 'history', direction: 'jump' },
    ]) {
      const r = await server.processRequest({
        jsonrpc: '2.0',
        id: 99,
        token,
        method: 'act',
        params: { seatId: 'seat-1', epoch: 1, idempotencyKey: 'k-bad', action: badAction },
      });
      assert.equal(r.error?.data?.errorCode, 'INVALID_PARAMS', `Expected INVALID_PARAMS for ${JSON.stringify(badAction)}`);
    }
  });

  it('dispatches all 5 vm.* MCP tools with strict Zod validation, VM_UNAVAILABLE fallback, and blocks privileged VM/host methods', async () => {
    // 1. Backend without optional vm* methods -> VM_UNAVAILABLE on valid params, INVALID_PARAMS on malformed params
    const noVmBackend: BatonPassBackend = {
      async seatList() { return { seats: [] }; },
      async seatOpen() { throw new Error('unused'); },
      async seatClose() { throw new Error('unused'); },
      async observe() { throw new Error('unused'); },
      async act() { throw new Error('unused'); },
      async floorStatus() { throw new Error('unused'); },
      async floorWait() { throw new Error('unused'); },
      async floorAckDelta() { throw new Error('unused'); },
      async outboxList() { return { transactions: [] }; },
      async outboxGet() { return { transaction: null }; },
    };
    const noVmServer = new BatonPassIpcServer({ socketPath: '/tmp/unused-novm.sock', backend: noVmBackend });
    const noVmToken = noVmServer.issuePrincipalToken('agent-novm');

    for (const [method, params] of [
      ['vm.status', {}],
      ['vm.observe', { want: ['screenshot', 'windows'], maxWidth: 1280 }],
      ['vm.act', { epoch: 1, idempotencyKey: 'k1', action: { kind: 'wait', ms: 100 } }],
      ['vm.exec', { epoch: 1, idempotencyKey: 'k2', command: 'ls -la', timeoutMs: 5000 }],
      ['vm.floor.ack_delta', { deltaVersion: 1 }],
    ] as const) {
      const res = await noVmServer.processRequest({
        jsonrpc: '2.0',
        id: 1,
        token: noVmToken,
        method,
        params: { ...params },
      });
      assert.equal(
        res.error?.data?.errorCode,
        'VM_UNAVAILABLE',
        `Expected VM_UNAVAILABLE for ${method} when backend lacks vm* methods`,
      );
    }

    // 2. Privileged VM/host methods MUST stay 100% blocked (METHOD_NOT_ALLOWED)
    for (const forbidden of [
      'approve',
      'vm.install',
      'vm.expand_disk',
      'vm.snapshot_create',
      'vm.snapshot_restore',
      'vm.delete',
      'vm.set_folders',
      'vm.send_clipboard',
      'vm.set_spatial_state',
      'vm.set_spatial_tool',
      'vm.set_membrane_hud',
      'spatial.add_fence',
      'spatial.add_directive',
      'spatial.clear',
      'membrane.drop',
      'membrane.ingest',
      'membrane.clear',
      'coedit.unlock',
      'coedit.clear',
      'guest.probe_region',
      'clipboard.read',
      'folder.grant',
    ]) {
      const res = await noVmServer.processRequest({
        jsonrpc: '2.0',
        id: 2,
        token: noVmToken,
        method: forbidden as never,
        params: {},
      });
      assert.equal(
        res.error?.data?.errorCode,
        'METHOD_NOT_ALLOWED',
        `Expected METHOD_NOT_ALLOWED for forbidden method ${forbidden}`,
      );
    }

    // 3. Full VM backend happy path + all 9 VmActAction kinds + strict Zod rejection matrix
    const vmCalls: Array<{ method: string; principalId: string; params?: unknown }> = [];
    const vmBackend: BatonPassBackend = {
      ...noVmBackend,
      async vmStatus(principalId) {
        vmCalls.push({ method: 'vm.status', principalId });
        return {
          state: 'running',
          guestConnected: true,
          guestPermissions: { accessibility: true, screenRecording: true },
          sharedFolders: [{ mountName: 'proj', guestPath: '/Volumes/My Shared Files/proj', mode: 'ro' }],
          floor: {
            seatId: 'vm_macos',
            seatInstanceId: 'vm-inst-1',
            epoch: 2,
            globalFocusSeq: 1,
            docGen: 1,
            owner: 'AGENT',
            state: 'Agent',
            pendingDeltaVersion: null,
            ackedDeltaVersion: 0,
            canAgentObserve: true,
            canAgentAct: true,
            updatedAt: Date.now(),
          },
          pendingDelta: null,
        };
      },
      async vmObserve(principalId, params) {
        vmCalls.push({ method: 'vm.observe', principalId, params });
        return {
          seatId: 'vm_macos',
          seatInstanceId: 'vm-inst-1',
          epoch: 2,
          state: 'Agent',
          apps: [{ name: 'Finder', bundleId: 'com.apple.finder', pid: 100, active: true, hidden: false }],
        };
      },
      async vmAct(principalId, params) {
        vmCalls.push({ method: 'vm.act', principalId, params });
        return {
          ok: true,
          seatId: 'vm_macos',
          seatInstanceId: 'vm-inst-1',
          epoch: params.epoch,
          idempotencyKey: params.idempotencyKey,
        };
      },
      async vmExec(principalId, params) {
        vmCalls.push({ method: 'vm.exec', principalId, params });
        return {
          ok: true,
          seatId: 'vm_macos',
          seatInstanceId: 'vm-inst-1',
          epoch: params.epoch,
          idempotencyKey: params.idempotencyKey,
          decision: 'ALLOW',
          exitCode: 0,
          stdout: 'ok\n',
          stderr: '',
        };
      },
      async vmFloorAckDelta(principalId, params) {
        vmCalls.push({ method: 'vm.floor.ack_delta', principalId, params });
        return {
          ok: true,
          floor: {
            seatId: 'vm_macos',
            seatInstanceId: 'vm-inst-1',
            epoch: 3,
            globalFocusSeq: 2,
            docGen: 1,
            owner: 'AGENT',
            state: 'Agent',
            pendingDeltaVersion: null,
            ackedDeltaVersion: params.deltaVersion,
            canAgentObserve: true,
            canAgentAct: true,
            updatedAt: Date.now(),
          },
        };
      },
    };

    const vmServer = new BatonPassIpcServer({ socketPath: '/tmp/unused-vm.sock', backend: vmBackend });
    const vmToken = vmServer.issuePrincipalToken('agent-vm');

    const rStatus = await vmServer.processRequest({
      jsonrpc: '2.0',
      id: 10,
      token: vmToken,
      method: 'vm.status',
      params: {},
    });
    assert.equal(rStatus.error, undefined);

    const rObs = await vmServer.processRequest({
      jsonrpc: '2.0',
      id: 11,
      token: vmToken,
      method: 'vm.observe',
      params: { want: ['screenshot', 'windows', 'ax', 'apps', 'focused'], maxWidth: 1280, ackDirectiveIds: ['dir-1'] },
    });
    assert.equal(rObs.error, undefined);

    // Wave 2 + Wave 3: vm.observe permits empty want[] when acknowledging directives, drops, or co-edit diffs
    const rObsAckOnly = await vmServer.processRequest({
      jsonrpc: '2.0',
      id: 12,
      token: vmToken,
      method: 'vm.observe',
      params: {
        want: [],
        ackDirectiveIds: ['dir-2'],
        ackDropIds: ['drop_1'],
        ackCoEditIds: ['coedit_1'],
      },
    });
    assert.equal(rObsAckOnly.error, undefined);

    const validVmActions = [
      { kind: 'click', x: 100, y: 200, button: 'left' },
      { kind: 'double_click', x: 120, y: 220, button: 'left' },
      { kind: 'move', x: 150, y: 250 },
      { kind: 'drag', fromX: 10, fromY: 10, toX: 200, toY: 200, durationMs: 300 },
      { kind: 'scroll', x: 300, y: 300, deltaX: 0, deltaY: -120 },
      { kind: 'type', text: 'hello vm' },
      { kind: 'hotkey', key: 'k', modifiers: ['command', 'shift'] },
      { kind: 'open_app', app: 'TextEdit' },
      { kind: 'wait', ms: 500 },
    ];
    for (let i = 0; i < validVmActions.length; i += 1) {
      const rAct = await vmServer.processRequest({
        jsonrpc: '2.0',
        id: 20 + i,
        token: vmToken,
        method: 'vm.act',
        params: {
          epoch: 2,
          idempotencyKey: `vm-act-${i}`,
          action: validVmActions[i],
          ...(i === 0 ? { ackDirectiveIds: ['dir-1'] } : {}),
        },
      });
      assert.equal(rAct.error, undefined, `Expected valid vm.act ${JSON.stringify(validVmActions[i])} to succeed`);
    }

    const rExec = await vmServer.processRequest({
      jsonrpc: '2.0',
      id: 40,
      token: vmToken,
      method: 'vm.exec',
      params: { epoch: 2, idempotencyKey: 'vm-exec-1', command: 'uname -a', cwd: '/tmp', timeoutMs: 10_000 },
    });
    assert.equal(rExec.error, undefined);

    const rAck = await vmServer.processRequest({
      jsonrpc: '2.0',
      id: 41,
      token: vmToken,
      method: 'vm.floor.ack_delta',
      params: { deltaVersion: 1, seatInstanceId: 'vm-inst-1' },
    });
    assert.equal(rAck.error, undefined);
    assert.equal(vmCalls.length, 14);

    // Invalid params MUST fail strict Zod validation with INVALID_PARAMS
    const badVmRequests: Array<{ label: string; method: M1McpToolName; params: Record<string, unknown> }> = [
      { label: 'vm.status extra key', method: 'vm.status', params: { hostPath: '/Users/secret' } },
      { label: 'vm.observe maxWidth too small', method: 'vm.observe', params: { maxWidth: 100 } },
      { label: 'vm.observe maxWidth too large', method: 'vm.observe', params: { maxWidth: 4096 } },
      { label: 'vm.observe unknown channel', method: 'vm.observe', params: { want: ['clipboard'] } },
      { label: 'vm.observe empty ackDirectiveId', method: 'vm.observe', params: { ackDirectiveIds: [''] } },
      { label: 'vm.observe too many ackDirectiveIds', method: 'vm.observe', params: { ackDirectiveIds: Array.from({ length: 17 }, (_, i) => `d-${i}`) } },
      { label: 'vm.observe NUL in ackDirectiveIds', method: 'vm.observe', params: { ackDirectiveIds: ['dir\0evil'] } },
      { label: 'vm.observe empty ackDropId', method: 'vm.observe', params: { ackDropIds: [''] } },
      { label: 'vm.observe too many ackDropIds', method: 'vm.observe', params: { ackDropIds: Array.from({ length: 17 }, (_, i) => `drop_${i}`) } },
      { label: 'vm.observe NUL in ackDropIds', method: 'vm.observe', params: { ackDropIds: ['drop\0evil'] } },
      { label: 'vm.observe empty ackCoEditId', method: 'vm.observe', params: { ackCoEditIds: [''] } },
      { label: 'vm.observe too many ackCoEditIds', method: 'vm.observe', params: { ackCoEditIds: Array.from({ length: 17 }, (_, i) => `co_${i}`) } },
      { label: 'vm.observe NUL in ackCoEditIds', method: 'vm.observe', params: { ackCoEditIds: ['co\0evil'] } },
      { label: 'vm.observe extra membrane write field', method: 'vm.observe', params: { membraneDrops: [] } },
      { label: 'vm.act empty ackDirectiveId', method: 'vm.act', params: { epoch: 1, idempotencyKey: 'k', action: { kind: 'wait', ms: 100 }, ackDirectiveIds: [''] } },
      { label: 'vm.act extra spatialFences write field', method: 'vm.act', params: { epoch: 1, idempotencyKey: 'k', action: { kind: 'wait', ms: 100 }, spatialFences: [] } },
      { label: 'vm.act wait < 10', method: 'vm.act', params: { epoch: 1, idempotencyKey: 'k', action: { kind: 'wait', ms: 5 } } },
      { label: 'vm.act wait > 10000', method: 'vm.act', params: { epoch: 1, idempotencyKey: 'k', action: { kind: 'wait', ms: 20_000 } } },
      { label: 'vm.act invalid modifier', method: 'vm.act', params: { epoch: 1, idempotencyKey: 'k', action: { kind: 'hotkey', key: 'c', modifiers: ['super'] } } },
      { label: 'vm.act open_app NUL', method: 'vm.act', params: { epoch: 1, idempotencyKey: 'k', action: { kind: 'open_app', app: 'Mail\0evil' } } },
      { label: 'vm.act type > 4096', method: 'vm.act', params: { epoch: 1, idempotencyKey: 'k', action: { kind: 'type', text: 'x'.repeat(4097) } } },
      { label: 'vm.act unknown kind', method: 'vm.act', params: { epoch: 1, idempotencyKey: 'k', action: { kind: 'paste_clipboard' } } },
      { label: 'vm.exec empty command', method: 'vm.exec', params: { epoch: 1, idempotencyKey: 'k', command: '' } },
      { label: 'vm.exec command > 8192', method: 'vm.exec', params: { epoch: 1, idempotencyKey: 'k', command: 'a'.repeat(8193) } },
      { label: 'vm.exec command NUL', method: 'vm.exec', params: { epoch: 1, idempotencyKey: 'k', command: 'ls\0-la' } },
      { label: 'vm.exec timeout < 1000', method: 'vm.exec', params: { epoch: 1, idempotencyKey: 'k', command: 'ls', timeoutMs: 500 } },
      { label: 'vm.exec timeout > 60000', method: 'vm.exec', params: { epoch: 1, idempotencyKey: 'k', command: 'ls', timeoutMs: 90_000 } },
      { label: 'vm.exec extra approve key', method: 'vm.exec', params: { epoch: 1, idempotencyKey: 'k', command: 'ls', approve: true } },
      { label: 'vm.floor.ack_delta version 0', method: 'vm.floor.ack_delta', params: { deltaVersion: 0 } },
    ];
    for (const tc of badVmRequests) {
      const r = await vmServer.processRequest({
        jsonrpc: '2.0',
        id: 99,
        token: vmToken,
        method: tc.method,
        params: tc.params,
      });
      assert.equal(
        r.error?.data?.errorCode,
        'INVALID_PARAMS',
        `Expected INVALID_PARAMS for ${tc.label}, got ${JSON.stringify(r)}`,
      );
    }
  });
});
