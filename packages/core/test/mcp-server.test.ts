import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { M1McpToolName } from '@batonpass/protocol';
import { BatonPassIpcServer, M1_MCP_TOOLS, type BatonPassBackend } from '../src/index.js';

function createStubBackend(calls: Array<{ method: string; params: unknown }>): BatonPassBackend {
  return {
    seatList: async () => [],
    seatOpen: async () => {
      throw new Error('unused');
    },
    seatClose: async () => ({ closed: true }),
    observe: async () => {
      throw new Error('unused');
    },
    act: async () => {
      throw new Error('unused');
    },
    floorStatus: async () => {
      throw new Error('unused');
    },
    floorWait: async () => {
      throw new Error('unused');
    },
    floorAckDelta: async () => {
      throw new Error('unused');
    },
    outboxList: async () => [],
    outboxGet: async () => null,
    vmStatus: async () => {
      calls.push({ method: 'vm.status', params: {} });
      return {
        state: 'running',
        guestConnected: true,
        guestPermissions: { accessibility: true, screenRecording: true },
        sharedFolders: [],
        floor: {
          seatId: 'vm_macos',
          seatInstanceId: 'vm-1',
          state: 'Agent',
          epoch: 1,
          docGen: 1,
          owner: 'agent',
          updatedAt: Date.now(),
        },
        timeline: {
          recordingEnabled: true,
          totalSteps: 0,
          recentSteps: [],
          checkpoints: [],
          pendingRewind: null,
        },
      };
    },
    vmObserve: async (_p, params) => {
      calls.push({ method: 'vm.observe', params });
      return {
        seatId: 'vm_macos',
        seatInstanceId: 'vm-1',
        epoch: 1,
        state: 'Agent',
      };
    },
    vmAct: async (_p, params) => {
      calls.push({ method: 'vm.act', params });
      return {
        ok: true,
        seatId: 'vm_macos',
        seatInstanceId: 'vm-1',
        epoch: params.epoch,
        idempotencyKey: params.idempotencyKey,
      };
    },
    vmExec: async (_p, params) => {
      calls.push({ method: 'vm.exec', params });
      return {
        ok: true,
        seatId: 'vm_macos',
        seatInstanceId: 'vm-1',
        epoch: params.epoch,
        idempotencyKey: params.idempotencyKey,
        exitCode: 0,
      };
    },
    vmFloorAckDelta: async (_p, params) => {
      calls.push({ method: 'vm.floor.ack_delta', params });
      return {
        ok: true,
        floor: {
          seatId: 'vm_macos',
          seatInstanceId: 'vm-1',
          state: 'Agent',
          epoch: 2,
          docGen: 1,
          owner: 'agent',
          updatedAt: Date.now(),
        },
      };
    },
  };
}

describe('Wave 4: MCP server strictly preserves 15 tools and validates ackRewindId', () => {
  it('enforces exact 15-tool surface and blocks all Wave 4 timeline/trajectory write or guest-internal methods', async () => {
    assert.equal(M1_MCP_TOOLS.length, 15);
    const calls: Array<{ method: string; params: unknown }> = [];
    const server = new BatonPassIpcServer({
      socketPath: '/tmp/batonpass-test-unused.sock',
      backend: createStubBackend(calls),
    });
    const token = server.issuePrincipalToken('agent-w4');

    const forbiddenMethods = [
      'approve',
      'vm.rewind',
      'vm.timeline.rewind',
      'vm.timeline.checkpoint',
      'vm.trajectory.export',
      'vm.trajectory.set_recording',
      'guest.drain_trajectory',
      'guest.set_trajectory_recording',
      'guest.get_selected_files',
      'guest.read_file_chunk',
      'open_vm_more_menu',
    ];
    for (const method of forbiddenMethods) {
      const resp = await server.processRequest({
        jsonrpc: '2.0',
        id: 1,
        token,
        method: method as M1McpToolName,
        params: {},
      });
      assert.equal(resp.error?.data?.errorCode, 'METHOD_NOT_ALLOWED', `Expected ${method} rejected`);
    }
    assert.equal(calls.length, 0);
  });

  it('passes valid ackRewindId through vm.observe, vm.act, and vm.exec and rejects malformed ackRewindId', async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const server = new BatonPassIpcServer({
      socketPath: '/tmp/batonpass-test-unused.sock',
      backend: createStubBackend(calls),
    });
    const token = server.issuePrincipalToken('agent-w4');

    const rObs = await server.processRequest({
      jsonrpc: '2.0',
      id: 10,
      token,
      method: 'vm.observe',
      params: { want: [], ackRewindId: 'rwd_1750000000_abcd1234' },
    });
    assert.equal(rObs.error, undefined);
    assert.equal((calls[0]?.params as { ackRewindId?: string }).ackRewindId, 'rwd_1750000000_abcd1234');

    const rAct = await server.processRequest({
      jsonrpc: '2.0',
      id: 11,
      token,
      method: 'vm.act',
      params: {
        epoch: 1,
        idempotencyKey: 'k-act-rewind',
        action: { kind: 'wait', ms: 100 },
        ackRewindId: 'rwd_1750000000_abcd1234',
      },
    });
    assert.equal(rAct.error, undefined);
    assert.equal((calls[1]?.params as { ackRewindId?: string }).ackRewindId, 'rwd_1750000000_abcd1234');

    const rExec = await server.processRequest({
      jsonrpc: '2.0',
      id: 12,
      token,
      method: 'vm.exec',
      params: {
        epoch: 1,
        idempotencyKey: 'k-exec-rewind',
        command: 'echo hi',
        ackRewindId: 'rwd_1750000000_abcd1234',
      },
    });
    assert.equal(rExec.error, undefined);
    assert.equal((calls[2]?.params as { ackRewindId?: string }).ackRewindId, 'rwd_1750000000_abcd1234');

    // Malformed ackRewindId & injected write fields MUST fail strict Zod validation
    const invalidCases: Array<{ label: string; method: M1McpToolName; params: Record<string, unknown> }> = [
      { label: 'vm.observe empty ackRewindId', method: 'vm.observe', params: { ackRewindId: '' } },
      { label: 'vm.observe NUL ackRewindId', method: 'vm.observe', params: { ackRewindId: 'rwd_\0bad' } },
      { label: 'vm.observe >80 ackRewindId', method: 'vm.observe', params: { ackRewindId: 'r'.repeat(81) } },
      { label: 'vm.observe unknown rewindTo', method: 'vm.observe', params: { rewindTo: 'cp_1' } },
      {
        label: 'vm.act empty ackRewindId',
        method: 'vm.act',
        params: { epoch: 1, idempotencyKey: 'k', action: { kind: 'wait', ms: 100 }, ackRewindId: '' },
      },
      {
        label: 'vm.act NUL ackRewindId',
        method: 'vm.act',
        params: { epoch: 1, idempotencyKey: 'k', action: { kind: 'wait', ms: 100 }, ackRewindId: 'rwd\0x' },
      },
      {
        label: 'vm.exec empty ackRewindId',
        method: 'vm.exec',
        params: { epoch: 1, idempotencyKey: 'k', command: 'echo 1', ackRewindId: '' },
      },
      {
        label: 'vm.exec >80 ackRewindId',
        method: 'vm.exec',
        params: { epoch: 1, idempotencyKey: 'k', command: 'echo 1', ackRewindId: 'x'.repeat(81) },
      },
      {
        label: 'vm.exec unknown checkpoint write key',
        method: 'vm.exec',
        params: { epoch: 1, idempotencyKey: 'k', command: 'echo 1', createCheckpoint: true },
      },
    ];

    for (const tc of invalidCases) {
      const resp = await server.processRequest({
        jsonrpc: '2.0',
        id: 99,
        token,
        method: tc.method,
        params: tc.params,
      });
      assert.equal(
        resp.error?.data?.errorCode,
        'INVALID_PARAMS',
        `Expected INVALID_PARAMS for ${tc.label}, got ${JSON.stringify(resp)}`,
      );
    }
  });
});
