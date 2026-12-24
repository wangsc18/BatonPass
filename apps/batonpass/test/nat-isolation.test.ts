import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type os from 'node:os';
import { describe, it } from 'node:test';
import {
  DEFAULT_APPLE_VM_NAT_GATEWAY,
  GUEST_PROBE_BLOCKED_MARKER,
  GUEST_PROBE_REACHABLE_MARKER,
  buildGuestTcpProbeCommand,
  discoverHostIpv4InterfaceSummary,
  discoverHostNonLoopbackIpv4Interfaces,
  parseVerifyNatCliArgs,
  verifyLoopbackNatIsolation,
  type GuestVmExecInput,
} from '../src/demo/verify-nat-isolation.js';

function makeIfaceInfo(address: string, internal = false, family: 'IPv4' | 'IPv6' = 'IPv4'): os.NetworkInterfaceInfo {
  if (family === 'IPv6') {
    return {
      address,
      netmask: 'ffff:ffff:ffff:ffff::',
      family: 'IPv6',
      mac: '00:00:00:00:00:00',
      internal,
      cidr: `${address}/64`,
      scopeid: 0,
    };
  }
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:11:22:33:44:55',
    internal,
    cidr: `${address}/24`,
  };
}

describe('M3 §2.4 VM NAT Isolation Verifier (127.0.0.1-only SMTP & Demo ERP)', () => {
  it('prioritizes Apple VM NAT gateway interfaces (bridge100 / 192.168.64.1), filters loopback/IPv6, and skips synthetic Fake-IP TUN proxies (utun* 198.18.x.x) while keeping real VPN utun interfaces', () => {
    const summary = discoverHostIpv4InterfaceSummary(() => ({
      lo0: [makeIfaceInfo('127.0.0.1', true), makeIfaceInfo('::1', true, 'IPv6')],
      en0: [makeIfaceInfo('10.20.30.40', false), makeIfaceInfo('fe80::1', false, 'IPv6')],
      bridge100: [makeIfaceInfo('192.168.64.1', false)],
      bridge101: [makeIfaceInfo('192.168.65.1', false)],
      utun4: [makeIfaceInfo('198.18.0.1', false)],
      utun5: [makeIfaceInfo('10.8.0.2', false)],
    }));

    const discovered = summary.interfaces;
    assert.equal(discovered.length, 4);
    assert.equal(discovered[0]!.interfaceName, 'bridge100');
    assert.equal(discovered[0]!.address, '192.168.64.1');
    assert.equal(discovered[0]!.isVmNatGateway, true);
    assert.equal(discovered[1]!.interfaceName, 'bridge101');
    assert.equal(discovered[1]!.isVmNatGateway, true);
    assert.equal(discovered[2]!.interfaceName, 'en0');
    assert.equal(discovered[2]!.address, '10.20.30.40');
    assert.equal(discovered[2]!.isVmNatGateway, false);
    assert.equal(discovered[3]!.interfaceName, 'utun5');
    assert.equal(discovered[3]!.address, '10.8.0.2');

    assert.equal(summary.skippedSyntheticTunInterfaces.length, 1);
    assert.equal(summary.skippedSyntheticTunInterfaces[0]!.interfaceName, 'utun4');
    assert.equal(summary.skippedSyntheticTunInterfaces[0]!.address, '198.18.0.1');
  });

  it('proves real loopback SMTP & ERP servers succeed on 127.0.0.1 and refuse TCP connections on every non-loopback host IPv4 interface', async () => {
    const report = await verifyLoopbackNatIsolation({
      tcpTimeoutMs: 1500,
    });

    assert.equal(report.services.managedByVerifier, true);
    assert.ok(report.services.smtpPort > 0);
    assert.ok(report.services.smtpHttpPort && report.services.smtpHttpPort > 0);
    assert.ok(report.services.erpPort > 0);

    // 1. Host 127.0.0.1 checks must all succeed (SMTP banner 220 + SMTP HTTP /health + ERP /health)
    assert.equal(report.hostLoopbackPassed, true);
    assert.equal(report.evidenceSummary.hostLoopback, 'tested_pass');
    assert.equal(report.hostLoopbackChecks.length, 3);
    assert.ok(report.hostLoopbackChecks.every((c) => c.reachable === true));

    // 2. Non-loopback host IPv4 interfaces (if present on host) must ALL refuse connections (ECONNREFUSED)
    assert.equal(report.guestVmProbe, 'not_requested');
    assert.equal(report.evidenceSummary.guestVmViaNat, 'not_requested');

    if (report.discoveredNonLoopbackInterfaces.length > 0) {
      assert.equal(report.hostNonLoopbackEvidence, 'tested_isolated');
      assert.equal(report.hostNonLoopbackIsolationPassed, true);
      assert.equal(report.evidenceSummary.hostNonLoopback, 'tested_pass');
      assert.equal(report.passed, true);
      assert.equal(
        report.hostNonLoopbackChecks.length,
        report.discoveredNonLoopbackInterfaces.length * 3,
      );
      for (const check of report.hostNonLoopbackChecks) {
        assert.equal(check.reachable, false, `Expected ${check.host}:${check.port} to be unreachable`);
        assert.equal(check.isolated, true);
        assert.ok(
          check.errorCode === 'ECONNREFUSED' ||
            check.errorCode === 'EHOSTUNREACH' ||
            check.errorCode === 'ENETUNREACH' ||
            check.errorCode === 'ETIMEDOUT',
          `Unexpected error code for ${check.host}:${check.port}: ${String(check.errorCode)}`,
        );
      }
    } else {
      // Honest reporting if run on an interface-less container
      assert.equal(report.hostNonLoopbackEvidence, 'insufficient_no_non_loopback_iface');
      assert.equal(report.passed, false);
    }
  });

  it('passes Guest VM probe when mock vmExec proves both guest 127.0.0.1 and NAT gateway are blocked for all service ports', async () => {
    const probedTargets: Array<{ kind: string; host: string; port: number; service: string }> = [];

    const report = await verifyLoopbackNatIsolation({
      viaVmMcp: true,
      natGatewayIp: DEFAULT_APPLE_VM_NAT_GATEWAY,
      vmExec: async (input: GuestVmExecInput) => {
        probedTargets.push({
          kind: input.targetKind,
          host: input.targetHost,
          port: input.targetPort,
          service: input.service,
        });
        assert.match(input.command, /\/usr\/bin\/nc -z -G 2/);
        return {
          ok: true,
          exitCode: 0,
          stdout: `${GUEST_PROBE_BLOCKED_MARKER}\n`,
          stderr: '',
        };
      },
    });

    assert.equal(report.hostLoopbackPassed, true);
    assert.equal(report.guestVmProbe, 'tested_isolated');
    assert.equal(report.evidenceSummary.guestVmViaNat, 'tested_pass');
    // 3 services (smtp, smtp_http, erp) x at least 2 target kinds (127.0.0.1 + NAT gateway)
    assert.ok(report.guestVmChecks.length >= 6);
    assert.ok(report.guestVmChecks.every((c) => c.reachable === false && c.isolated === true));
    assert.ok(probedTargets.some((t) => t.kind === 'guest_loopback' && t.host === '127.0.0.1' && t.service === 'smtp'));
    assert.ok(probedTargets.some((t) => t.kind === 'nat_gateway' && t.host === DEFAULT_APPLE_VM_NAT_GATEWAY && t.service === 'smtp'));
    assert.ok(probedTargets.some((t) => t.kind === 'guest_loopback' && t.host === '127.0.0.1' && t.service === 'erp'));
    assert.ok(probedTargets.some((t) => t.kind === 'nat_gateway' && t.host === DEFAULT_APPLE_VM_NAT_GATEWAY && t.service === 'erp'));
    if (report.discoveredNonLoopbackInterfaces.length > 0) {
      assert.equal(report.passed, true);
    }
  });

  it('COUNTEREXAMPLE: fails immediately (guestVmProbe=failed_reachable, passed=false) if Guest VM unexpectedly reaches ERP or SMTP over VM NAT', async () => {
    const report = await verifyLoopbackNatIsolation({
      viaVmMcp: true,
      natGatewayIp: '192.168.64.1',
      vmExec: async (input: GuestVmExecInput) => {
        // Simulate an isolation breach: Guest VM reached ERP via VM NAT gateway!
        if (input.targetKind === 'nat_gateway' && input.service === 'erp') {
          return {
            ok: true,
            exitCode: 0,
            stdout: `${GUEST_PROBE_REACHABLE_MARKER}\n`,
            stderr: '',
          };
        }
        return {
          ok: true,
          exitCode: 0,
          stdout: `${GUEST_PROBE_BLOCKED_MARKER}\n`,
          stderr: '',
        };
      },
    });

    assert.equal(report.passed, false);
    assert.equal(report.guestVmProbe, 'failed_reachable');
    assert.equal(report.evidenceSummary.guestVmViaNat, 'tested_fail');
    const breach = report.guestVmChecks.find(
      (c) => c.targetKind === 'nat_gateway' && c.service === 'erp',
    );
    assert.ok(breach);
    assert.equal(breach.reachable, true);
    assert.equal(breach.isolated, false);
  });

  it('honestly reports guestVmProbe=untested_vm_offline and passed=false (never fakes pass) when VM is offline', async () => {
    const report = await verifyLoopbackNatIsolation({
      viaVmMcp: true,
      natGatewayIp: '192.168.64.1',
      vmExec: async () => ({
        ok: false,
        vmOffline: true,
        errorMessage: 'VM is not running (state="stopped")',
      }),
    });

    assert.equal(report.hostLoopbackPassed, true);
    assert.equal(report.guestVmProbe, 'untested_vm_offline');
    assert.equal(report.evidenceSummary.guestVmViaNat, 'untested_vm_offline');
    assert.equal(report.passed, false);
    assert.match(report.guestVmProbeReason ?? '', /not running|stopped/i);
  });

  it('fails closed (failed_probe_error) when Guest VM probe returns ambiguous output or execution failure', async () => {
    const report = await verifyLoopbackNatIsolation({
      viaVmMcp: true,
      natGatewayIp: '192.168.64.1',
      vmExec: async () => ({
        ok: true,
        exitCode: 0,
        stdout: 'unexpected-unmarked-output\n',
        stderr: '',
      }),
    });

    assert.equal(report.passed, false);
    assert.equal(report.guestVmProbe, 'failed_probe_error');
    assert.equal(report.evidenceSummary.guestVmViaNat, 'tested_fail');
  });

  it('COUNTEREXAMPLE (host-side): detects an insecurely 0.0.0.0-bound service as failed_exposed when non-loopback interface exists', async () => {
    const discovered = discoverHostNonLoopbackIpv4Interfaces();
    if (discovered.length === 0) {
      return;
    }

    // Bind deliberately leaky servers on 0.0.0.0 and track every socket so close() never hangs.
    const openSockets = new Set<net.Socket>();
    const trackSocket = (socket: net.Socket) => {
      openSockets.add(socket);
      socket.on('error', () => {
        socket.destroy();
      });
      socket.on('close', () => {
        openSockets.delete(socket);
      });
    };

    const leakySmtp = net.createServer((socket) => {
      trackSocket(socket);
      socket.write('220 leaky-server ESMTP\r\n');
      socket.end();
    });
    const leakyErp = http.createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        Connection: 'close',
      });
      res.end('{"ok":true}');
    });
    leakyErp.on('connection', trackSocket);

    try {
      const smtpPort = await new Promise<number>((resolve, reject) => {
        leakySmtp.once('error', reject);
        leakySmtp.listen(0, '0.0.0.0', () => {
          const addr = leakySmtp.address();
          assert.ok(addr && typeof addr !== 'string');
          resolve(addr.port);
        });
      });
      const erpPort = await new Promise<number>((resolve, reject) => {
        leakyErp.once('error', reject);
        leakyErp.listen(0, '0.0.0.0', () => {
          const addr = leakyErp.address();
          assert.ok(addr && typeof addr !== 'string');
          resolve(addr.port);
        });
      });

      const report = await verifyLoopbackNatIsolation({
        existingPorts: { smtpPort, erpPort },
        tcpTimeoutMs: 1500,
      });

      assert.equal(report.hostLoopbackPassed, true);
      assert.equal(report.hostNonLoopbackEvidence, 'failed_exposed');
      assert.equal(report.hostNonLoopbackIsolationPassed, false);
      assert.equal(report.evidenceSummary.hostNonLoopback, 'tested_fail');
      assert.equal(report.passed, false);
      assert.ok(report.hostNonLoopbackChecks.some((c) => c.reachable === true && c.isolated === false));
    } finally {
      leakyErp.closeAllConnections();
      for (const socket of openSockets) {
        socket.destroy();
      }
      openSockets.clear();
      await Promise.all([
        new Promise<void>((resolve) => leakySmtp.close(() => resolve())),
        new Promise<void>((resolve) => leakyErp.close(() => resolve())),
      ]);
    }
  });

  it('validates CLI flags and refuses unsafe guest probe target strings', () => {
    const parsed = parseVerifyNatCliArgs([
      '--via-vm-mcp',
      '--nat-gateway',
      '192.168.64.1',
      '--smtp-port',
      '2525',
      '--smtp-http-port=2580',
      '--erp-port',
      '2590',
    ]);
    assert.equal(parsed.viaVmMcp, true);
    assert.equal(parsed.natGatewayIp, '192.168.64.1');
    assert.equal(parsed.smtpPort, 2525);
    assert.equal(parsed.smtpHttpPort, 2580);
    assert.equal(parsed.erpPort, 2590);

    assert.throws(() => buildGuestTcpProbeCommand('192.168.64.1; rm -rf /', 2525));
    assert.throws(() => buildGuestTcpProbeCommand('192.168.64.1', 0));
  });
});
