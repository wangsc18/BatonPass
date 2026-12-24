import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  GUEST_CALL_METHODS,
  type AgentSessionIdentity,
  type ExplorationPolicyConfig,
  type ExplorationSlotPublicView,
  type ExplorationSlotStatus,
  type MultiNodeMergePlan,
  type SharedFolderGrant,
  type VmLifecycleState,
} from '@batonpass/protocol';
import {
  BatonAskManager,
  BatonRelayStore,
  HumanDecisionStore,
  ProcessTreeStore,
} from '@batonpass/core';
import { VmAgentController } from '../src/main/vm-agent-controller.js';
import {
  GUEST_CALL_ACCESS_POLICY,
  VmGuestCallRouter,
  sanitizeProcessTreeForGuest,
  stripHostSecretsForGuest,
  type GuestExplorationHandlers,
} from '../src/main/vm-guest-call-router.js';

const DSH_AGENT: AgentSessionIdentity = {
  agentId: 'dsh-worker-1',
  harness: 'dsh',
  model: 'deepseek-v3',
  label: 'dsh · route-a',
};

const CLAUDE_AGENT: AgentSessionIdentity = {
  agentId: 'claude-worker-2',
  harness: 'claude-code',
  model: 'claude-sonnet',
  label: 'Claude Code · route-b',
};

const CODEX_AGENT: AgentSessionIdentity = {
  agentId: 'codex-worker-3',
  harness: 'codex',
  model: 'gpt-5-codex',
  label: 'Codex · route-c',
};

const EXPLORATION_ISOLATION_NOTICE =
  '隔离分支槽防止多 Harness 并发覆盖与基线串线；同虚拟机内进程不构成防恶意偷看的强盲测隔离。';

interface Stage7TestEnv {
  tmpRoot: string;
  mainlineDir: string;
  mainlineFile: string;
  controller: VmAgentController;
  processTree: ProcessTreeStore;
  router: VmGuestCallRouter;
  policy: ExplorationPolicyConfig;
  setPolicy: (patch: Partial<ExplorationPolicyConfig>) => void;
  revokeGrant: (grantId: string) => void;
  setRecoveryRequired: (locked: boolean) => void;
  setVmState: (next: VmLifecycleState) => void;
  setAsyncHook: (hook: ((method: string) => Promise<void>) | null) => void;
  setForceUnconfirmedMerge: (flag: boolean) => void;
  getHandlerInvocationCount: () => number;
  getSlots: () => ExplorationSlotPublicView[];
  getMergePlans: () => MultiNodeMergePlan[];
  seedNodeId: string;
  cleanup: () => void;
}

function createStage7RouterEnv(opts?: {
  withExplorationHandlers?: boolean;
  initialPolicy?: Partial<ExplorationPolicyConfig>;
}): Stage7TestEnv {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'batonpass-stage7-bp-rpc-'));
  const mainlineDir = path.join(tmpRoot, 'mainline-workspace');
  fs.mkdirSync(mainlineDir, { recursive: true });
  const mainlineFile = path.join(mainlineDir, 'itinerary.txt');
  fs.writeFileSync(mainlineFile, 'MAINLINE_IMMUTABLE_CONTENT_V1\n', 'utf8');

  let vmState: VmLifecycleState = 'running';
  let recoveryRequired = false;
  let fakeNow = 1_760_000_000_000;
  let handlerInvocationCount = 0;
  let asyncHook: ((method: string) => Promise<void>) | null = null;
  let forceUnconfirmedMerge = false;

  const grants = new Map<string, SharedFolderGrant & { grantGeneration: number }>([
    [
      'grant-main',
      {
        id: 'grant-main',
        hostPath: mainlineDir,
        mountName: 'shared-workspace',
        mode: 'rw',
        enabled: true,
        addedAt: fakeNow,
        grantGeneration: 1,
      },
    ],
  ]);

  const controller = new VmAgentController({
    principalId: 'stage7-rpc-test',
    holdTimeoutMs: 5_000,
    ghostPreviewMs: 10,
    getVmState: () => vmState,
    getEnabledFolders: () => Array.from(grants.values()).filter((g) => g.enabled),
    getFolderChanges: () => [],
    callGuest: async (method) => {
      if (method === 'guest.observe') {
        return {
          displaySize: { width: 1440, height: 900, scale: 2 },
          apps: [{ name: 'Terminal', pid: 100, active: true, hidden: false }],
          screenshot: { base64: 'AAAA', mimeType: 'image/jpeg', width: 1280, height: 800 },
        };
      }
      return { ok: true };
    },
    onHoldCreated: () => {},
    onHoldResolved: () => {},
  });

  controller.onVmStartedFresh();
  controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });

  const processTree = new ProcessTreeStore({
    storePath: path.join(tmpRoot, 'process-tree.json'),
  });
  const seedCp = controller.recordCheckpoint({
    label: '基线节点',
    trigger: 'baseline',
    sharedFolderSnapshots: [
      {
        grantId: 'grant-main',
        mountName: 'shared-workspace',
        guestPath: '/Volumes/My Shared Files/shared-workspace',
        snapshotId: 'snap_seed_1',
        fileCount: 1,
        method: 'copy_fallback',
      },
    ],
    changedFileCount: 0,
    thumbnailBase64: 'SECRET_THUMBNAIL_SHOULD_BE_STRIPPED',
    recordAsStep: false,
  });
  const seedNode = processTree.recordSealedCheckpoint(seedCp, { kind: 'sealed' });

  const askManager = new BatonAskManager({ now: () => fakeNow, minTimeoutMsForTest: 50 });
  const relayStore = new BatonRelayStore({
    storePath: path.join(tmpRoot, 'relays.json'),
    now: () => fakeNow,
  });
  const humanDecisionStore = new HumanDecisionStore({
    storePath: path.join(tmpRoot, 'decisions.json'),
    now: () => fakeNow,
  });

  const policy: ExplorationPolicyConfig = {
    enabled: true,
    maxConcurrentSlots: 4,
    maxBranchesPerTask: 8,
    defaultSlotTtlMs: 2 * 60 * 60 * 1000,
    allowMultiHarnessParallel: true,
    ...opts?.initialPolicy,
  };

  let slotSeq = 0;
  let mergeSeq = 0;
  let mountGeneration = 1;
  const slots = new Map<string, ExplorationSlotPublicView & { hostSlotDir: string; taskId?: string }>();
  const taskBranchCounts = new Map<string, number>();
  const mergePlans = new Map<string, MultiNodeMergePlan>();

  const revokeGrant = (grantId: string) => {
    const grant = grants.get(grantId);
    if (!grant) return;
    grant.enabled = false;
    grant.grantGeneration += 1;
    mountGeneration += 1;
    for (const slot of slots.values()) {
      if (slot.sourceGrantId === grantId && slot.status === 'active') {
        slot.status = 'revoked';
        slot.releaseReason = 'source_grant_revoked';
        slot.updatedAt = ++fakeNow;
      }
    }
  };

  const explorationHandlers: GuestExplorationHandlers = {
    async forkExplore(input) {
      handlerInvocationCount += 1;
      if (asyncHook) {
        await asyncHook('bp.tree.fork_explore');
      }
      if (!policy.enabled) {
        throw Object.assign(new Error('Agent-initiated exploration is disabled by host policy'), {
          code: 'EXPLORATION_DISABLED',
        });
      }

      const grantId = input.sourceGrantId ?? 'grant-main';
      const grant = grants.get(grantId);
      if (!grant || !grant.enabled || grant.mode !== 'rw') {
        throw Object.assign(new Error(`Source grant "${grantId}" is revoked or not writable`), {
          code: 'GRANT_REVOKED',
        });
      }

      const activeSlots = Array.from(slots.values()).filter((s) => s.status === 'active');
      if (activeSlots.length >= policy.maxConcurrentSlots) {
        throw Object.assign(
          new Error(`Active exploration slot quota (${policy.maxConcurrentSlots}) exceeded`),
          { code: 'MAX_CONCURRENT_SLOTS_EXCEEDED' },
        );
      }

      if (!policy.allowMultiHarnessParallel && activeSlots.length > 0) {
        const callerHarness = input.agent?.harness ?? 'guest';
        const conflict = activeSlots.find(
          (s) => (s.assignedHarness?.harness ?? 'guest') !== callerHarness,
        );
        if (conflict) {
          throw Object.assign(
            new Error('Multi-harness parallel exploration is disabled by host policy'),
            { code: 'MULTI_HARNESS_PARALLEL_DISABLED' },
          );
        }
      }

      const taskKey = input.taskId ?? 'default-task';
      const usedBranches = taskBranchCounts.get(taskKey) ?? 0;
      if (usedBranches >= policy.maxBranchesPerTask) {
        throw Object.assign(
          new Error(`Task branch quota (${policy.maxBranchesPerTask}) exceeded for "${taskKey}"`),
          { code: 'MAX_BRANCHES_PER_TASK_EXCEEDED' },
        );
      }

      slotSeq += 1;
      mountGeneration += 1;
      taskBranchCounts.set(taskKey, usedBranches + 1);
      const slotId = `slot_${slotSeq}`;
      const mountName = `bp-slot-${slotSeq.toString(36).padStart(4, '0')}`;
      const baseNodeId = input.baseNodeId ?? seedNode.nodeId;
      const hostSlotDir = path.join(tmpRoot, 'private-slots', slotId);
      fs.mkdirSync(hostSlotDir, { recursive: true });
      fs.copyFileSync(mainlineFile, path.join(hostSlotDir, 'itinerary.txt'));

      const branchRes = processTree.recordExploreSlotBranch({
        baseNodeId,
        slotId,
        label: input.label ?? `探索 · ${input.premise.slice(0, 24)}`,
        premise: input.premise,
        assignedHarness: input.agent,
        exploreMode: 'directory_slot',
      });

      const slotRecord: ExplorationSlotPublicView & {
        hostSlotDir: string;
        hostPath: string;
        trustedUiNonce: string;
        taskId?: string;
      } = {
        slotId,
        slotLeaseId: `lease_${slotSeq}`,
        mountName,
        guestPath: `/Volumes/My Shared Files/${mountName}`,
        branchId: branchRes.branch.branchId,
        branchLabel: branchRes.branch.label,
        sourceGrantId: grant.id,
        sourceMountName: grant.mountName,
        baseNodeId,
        premise: input.premise,
        ...(input.agent ? { assignedHarness: { ...input.agent } } : {}),
        grantGeneration: grant.grantGeneration,
        mountGeneration,
        status: 'active',
        changedFileCount: 0,
        createdAt: ++fakeNow,
        updatedAt: fakeNow,
        expiresAt: fakeNow + policy.defaultSlotTtlMs,
        isolationNotice: EXPLORATION_ISOLATION_NOTICE,
        // Deliberately include host-private secrets to verify VmGuestCallRouter strips them!
        hostSlotDir,
        hostPath: grant.hostPath,
        trustedUiNonce: 'nonce-must-never-leak',
        ...(input.taskId ? { taskId: input.taskId } : {}),
      };
      slots.set(slotId, slotRecord);

      return {
        slot: slotRecord,
        branchId: branchRes.branch.branchId,
        policy: { ...policy },
      };
    },

    async listSlots(filter) {
      handlerInvocationCount += 1;
      if (asyncHook) {
        await asyncHook('bp.tree.list_slots');
      }
      let items = Array.from(slots.values());
      if (filter?.status && filter.status !== 'all') {
        items = items.filter((s) => s.status === filter.status);
      }
      if (filter?.branchId) {
        items = items.filter((s) => s.branchId === filter.branchId);
      }
      return {
        slots: items.map((s) => ({ ...s })),
        policy: { ...policy },
      };
    },

    async compareNodes(input) {
      handlerInvocationCount += 1;
      if (asyncHook) {
        await asyncHook('bp.tree.compare');
      }
      const targetSlot = input.slotId ? slots.get(input.slotId) : undefined;
      if (input.slotId && (!targetSlot || targetSlot.status === 'revoked')) {
        throw Object.assign(new Error(`Slot "${input.slotId}" is revoked or unavailable`), {
          code: 'GRANT_REVOKED',
        });
      }
      return {
        nodeIds: input.nodeIds ?? [input.fromNodeId, input.toNodeId].filter(Boolean),
        slotId: input.slotId ?? null,
        changedFiles: ['itinerary.txt'],
        // Deliberately inject secret keys to verify router stripping
        hostPath: mainlineDir,
        draftRootPath: path.join(tmpRoot, 'private-drafts'),
      };
    },

    async proposeMerge(input) {
      handlerInvocationCount += 1;
      if (asyncHook) {
        await asyncHook('bp.tree.propose_merge');
      }
      const grant = grants.get('grant-main');
      if (!grant || !grant.enabled) {
        throw Object.assign(new Error('Target grant has been revoked; merge proposal rejected'), {
          code: 'GRANT_REVOKED',
        });
      }

      mergeSeq += 1;
      const mergeId = input.mergeId ?? `merge_${mergeSeq}`;
      const selectedIds = input.selectedNodeIds ?? [seedNode.nodeId];
      const plan: MultiNodeMergePlan = {
        version: 1,
        mergeId,
        targetGrantId: grant.id,
        targetMountName: grant.mountName,
        targetBranchId: processTree.getPositions().liveBranchId,
        targetHeadNodeId: processTree.getPositions().liveHeadNodeId ?? seedNode.nodeId,
        baseNodeId: seedNode.nodeId,
        selectedNodes: selectedIds.map((nodeId, idx) => ({
          alias: String.fromCharCode(65 + idx),
          nodeId,
          branchId: processTree.getNode(nodeId)?.branchId ?? 'br_main',
          branchLabel: `Branch ${idx + 1}`,
          nodeLabel: processTree.getNode(nodeId)?.label ?? nodeId,
        })),
        instruction: input.instruction ?? input.summary ?? '合并候选改动',
        parsedRules: [],
        filePlans: [
          {
            relativePath: 'itinerary.txt',
            layer: 'file_assembly',
            action: 'take_from_node',
            changedByNodeIds: selectedIds,
            chosenNodeId: selectedIds[0],
            chosenAlias: 'A',
            reason: 'staged only; awaiting human confirmation before touching mainline',
            selected: true,
            conflictCount: 0,
          },
        ],
        decisionConflicts: [],
        layerCounts: {
          fileAssembly: 1,
          structuredDeterministic: 0,
          agentSemanticSlot: 0,
          conflicts: 0,
        },
        requiresAgentSlot: false,
        privateStagingDir: path.join(tmpRoot, 'private-merge-staging', mergeId),
        status: 'planned',
        createdAt: ++fakeNow,
        updatedAt: fakeNow,
      };
      mergePlans.set(mergeId, plan);

      // NOTE: Intentionally NEVER modifies `mainlineFile` or advances ProcessTree `liveHeadNodeId`!
      return {
        plan: plan as unknown as Omit<MultiNodeMergePlan, 'privateStagingDir'>,
        status: plan.status,
        requiresHumanConfirmation: (forceUnconfirmedMerge ? false : true) as true,
      };
    },

    async getMergeStatus(input) {
      handlerInvocationCount += 1;
      if (asyncHook) {
        await asyncHook('bp.tree.merge_status');
      }
      if (input.mergeId) {
        const found = mergePlans.get(input.mergeId) ?? null;
        return {
          plan: found as unknown as Omit<MultiNodeMergePlan, 'privateStagingDir'> | null,
        };
      }
      return {
        activePlans: Array.from(mergePlans.values()) as unknown as Array<
          Omit<MultiNodeMergePlan, 'privateStagingDir'>
        >,
      };
    },

    async releaseSlot(input) {
      handlerInvocationCount += 1;
      if (asyncHook) {
        await asyncHook('bp.tree.release_slot');
      }
      const existing = slots.get(input.slotId);
      if (!existing) {
        throw Object.assign(new Error(`Exploration slot "${input.slotId}" not found`), {
          code: 'SLOT_NOT_FOUND',
        });
      }
      if (existing.status === 'revoked') {
        throw Object.assign(new Error(`Exploration slot "${input.slotId}" was already revoked`), {
          code: 'GRANT_REVOKED',
        });
      }
      existing.status = 'released';
      existing.releaseReason = input.reason ?? 'released_by_agent';
      existing.updatedAt = ++fakeNow;
      return {
        slot: { ...existing },
        ...(input.sealLabel ? { sealedNodeId: `sealed_${existing.slotId}` } : {}),
      };
    },
  };

  const router = new VmGuestCallRouter({
    agentController: controller,
    askManager,
    relayStore,
    humanDecisionStore,
    ...(opts?.withExplorationHandlers === false ? {} : { explorationHandlers }),
    getVmState: () => vmState,
    getProcessTreeSnapshot: () =>
      processTree.toSanitizedState({
        steps: controller.getTimelineState().recentSteps,
        workspaceGeneration: mountGeneration,
        controlOwner: controller.getFloorSnapshot().state,
      }),
    isRecoveryRequired: () => recoveryRequired,
    onRequestTakeover: () => {
      if (controller.getFloorSnapshot().state !== 'Human') {
        controller.beginHumanTakeover();
      }
    },
    captureMilestone: async ({ label, note, agent }) => {
      const cp = controller.recordCheckpoint({
        label,
        trigger: 'agent_milestone',
        sharedFolderSnapshots: [],
        changedFileCount: 1,
        recordAsStep: true,
      });
      const node = processTree.recordSealedCheckpoint(cp, { kind: 'sealed', note, agent });
      return {
        nodeId: node.nodeId,
        branchId: node.branchId,
        kind: node.kind,
        label: node.label,
        ...(node.note ? { note: node.note } : {}),
        seq: node.seq,
        timestamp: node.timestamp,
        changedFileCount: node.changedFileCount,
        ...(node.agent ? { agent: node.agent } : {}),
      };
    },
    now: () => fakeNow,
  });

  return {
    tmpRoot,
    mainlineDir,
    mainlineFile,
    controller,
    processTree,
    router,
    policy,
    setPolicy: (patch) => {
      Object.assign(policy, patch);
    },
    revokeGrant,
    setRecoveryRequired: (locked) => {
      recoveryRequired = locked;
    },
    setVmState: (next) => {
      vmState = next;
    },
    setAsyncHook: (hook) => {
      asyncHook = hook;
    },
    setForceUnconfirmedMerge: (flag) => {
      forceUnconfirmedMerge = flag;
    },
    getHandlerInvocationCount: () => handlerInvocationCount,
    getSlots: () => Array.from(slots.values()),
    getMergePlans: () => Array.from(mergePlans.values()),
    seedNodeId: seedNode.nodeId,
    cleanup: () => {
      router.cancelAll('test_cleanup');
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    },
  };
}

describe('Stage 7 Guest bp.tree.* Reverse RPC Router & Multi-Harness Concurrency', () => {
  it('registers all 26 GUEST_CALL_METHODS in GUEST_CALL_ACCESS_POLICY, strips host secrets recursively, and fails closed when explorationHandlers are absent', async () => {
    assert.equal(GUEST_CALL_METHODS.length, 26);
    for (const method of GUEST_CALL_METHODS) {
      assert.ok(
        method in GUEST_CALL_ACCESS_POLICY,
        `GUEST_CALL_ACCESS_POLICY must define access mode for "${method}"`,
      );
    }
    assert.equal(GUEST_CALL_ACCESS_POLICY['bp.tree.fork_explore'], 'require_relay_write');
    assert.equal(GUEST_CALL_ACCESS_POLICY['bp.tree.propose_merge'], 'require_relay_write');
    assert.equal(GUEST_CALL_ACCESS_POLICY['bp.tree.release_slot'], 'require_relay_write');
    assert.equal(GUEST_CALL_ACCESS_POLICY['bp.tree.list_slots'], 'require_observe');
    assert.equal(GUEST_CALL_ACCESS_POLICY['bp.tree.compare'], 'require_observe');
    assert.equal(GUEST_CALL_ACCESS_POLICY['bp.tree.merge_status'], 'require_observe');

    const stripped = stripHostSecretsForGuest({
      ok: true,
      hostPath: '/tmp/secret-host',
      nested: {
        guestPath: '/Volumes/My Shared Files/bp-slot-0001',
        hostSlotDir: '/tmp/private-slot',
        privateStagingDir: '/tmp/private-staging',
        draftRootPath: '/tmp/drafts',
        thumbnailBase64: 'AAA',
        trustedUiNonce: 'nonce-123',
      },
      items: [{ slotId: 'slot_1', hostSlotDir: '/tmp/secret-item' }],
    });
    const strippedJson = JSON.stringify(stripped);
    assert.ok(strippedJson.includes('/Volumes/My Shared Files/bp-slot-0001'));
    for (const forbidden of [
      'hostPath',
      'hostSlotDir',
      'privateStagingDir',
      'draftRootPath',
      'thumbnailBase64',
      'trustedUiNonce',
    ]) {
      assert.equal(strippedJson.includes(forbidden), false, `Must strip forbidden key "${forbidden}"`);
    }

    // Without explorationHandlers, all 6 bp.tree.* methods must fail closed with EXPLORATION_UNAVAILABLE
    const env = createStage7RouterEnv({ withExplorationHandlers: false });
    try {
      const checks: Array<{ method: (typeof GUEST_CALL_METHODS)[number]; params: Record<string, unknown> }> = [
        { method: 'bp.tree.fork_explore', params: { premise: 'try visitor gate' } },
        { method: 'bp.tree.list_slots', params: {} },
        { method: 'bp.tree.compare', params: { nodeIds: [env.seedNodeId] } },
        { method: 'bp.tree.propose_merge', params: { selectedNodeIds: [env.seedNodeId], instruction: 'keep A' } },
        { method: 'bp.tree.merge_status', params: {} },
        { method: 'bp.tree.release_slot', params: { slotId: 'slot_1' } },
      ];
      for (const [idx, item] of checks.entries()) {
        const res = await env.router.handleCall({
          connId: 1,
          guestReqId: `unavail-${idx}`,
          method: item.method,
          params: item.params,
          agent: DSH_AGENT,
        });
        assert.equal(res.ok, false);
        assert.equal(res.code, 'EXPLORATION_UNAVAILABLE');
      }
    } finally {
      env.cleanup();
    }
  });

  it('supports concurrent multi-harness bp.tree.* exploration, strips secrets, and guarantees propose_merge never overwrites mainline without human confirmation', async () => {
    const env = createStage7RouterEnv();
    try {
      const baselineMainlineContent = fs.readFileSync(env.mainlineFile, 'utf8');
      const baselineHeadNodeId = env.processTree.getPositions().liveHeadNodeId;

      // 1. Concurrent bp.tree.fork_explore from dsh + claude-code + codex simultaneously
      const [forkA, forkB, forkC] = await Promise.all([
        env.router.handleCall({
          connId: 10,
          guestReqId: 'fork-dsh',
          method: 'bp.tree.fork_explore',
          params: {
            baseNodeId: env.seedNodeId,
            premise: '路线甲：从楼后访客入口进入',
            label: '方案甲（访客入口）',
            taskId: 'task-stage7',
          },
          agent: DSH_AGENT,
        }),
        env.router.handleCall({
          connId: 11,
          guestReqId: 'fork-claude',
          method: 'bp.tree.fork_explore',
          params: {
            baseNodeId: env.seedNodeId,
            premise: '路线乙：正门早高峰错峰',
            label: '方案乙（正门错峰）',
            taskId: 'task-stage7',
          },
          agent: CLAUDE_AGENT,
        }),
        env.router.handleCall({
          connId: 12,
          guestReqId: 'fork-codex',
          method: 'bp.tree.fork_explore',
          params: {
            baseNodeId: env.seedNodeId,
            premise: '路线丙：合并报价与备注结构',
            label: '方案丙（结构整理）',
            taskId: 'task-stage7',
          },
          agent: CODEX_AGENT,
        }),
      ]);

      assert.equal(forkA.ok, true);
      assert.equal(forkB.ok, true);
      assert.equal(forkC.ok, true);

      const resA = forkA.result as { slot: ExplorationSlotPublicView; branchId: string };
      const resB = forkB.result as { slot: ExplorationSlotPublicView; branchId: string };
      const resC = forkC.result as { slot: ExplorationSlotPublicView; branchId: string };

      // Strictly isolated slotIds, mountNames, guestPaths, branchIds, and harness attributions
      const slotIds = new Set([resA.slot.slotId, resB.slot.slotId, resC.slot.slotId]);
      const guestPaths = new Set([resA.slot.guestPath, resB.slot.guestPath, resC.slot.guestPath]);
      const branchIds = new Set([resA.branchId, resB.branchId, resC.branchId]);
      assert.equal(slotIds.size, 3);
      assert.equal(guestPaths.size, 3);
      assert.equal(branchIds.size, 3);
      assert.equal(resA.slot.assignedHarness?.harness, 'dsh');
      assert.equal(resB.slot.assignedHarness?.harness, 'claude-code');
      assert.equal(resC.slot.assignedHarness?.harness, 'codex');
      assert.equal(resA.slot.isolationNotice, EXPLORATION_ISOLATION_NOTICE);

      // Verify zero host secrets leaked in fork responses
      for (const reply of [forkA, forkB, forkC]) {
        const json = JSON.stringify(reply.result);
        assert.equal(json.includes('hostSlotDir'), false);
        assert.equal(json.includes('hostPath'), false);
        assert.equal(json.includes('trustedUiNonce'), false);
      }

      // 2. bp.tree (plain) projects new DAG branch metadata (premise, slotId, assignedHarness, exploreMode) cleanly
      const treeReply = await env.router.handleCall({
        connId: 10,
        guestReqId: 'tree-plain',
        method: 'bp.tree',
        params: {},
        agent: DSH_AGENT,
      });
      assert.equal(treeReply.ok, true);
      const sanitizedTree = sanitizeProcessTreeForGuest(
        env.processTree.toSanitizedState({
          steps: [],
          workspaceGeneration: 1,
          controlOwner: 'Agent',
        }),
      );
      const exploreBranchA = sanitizedTree.branches.find((b) => b.branchId === resA.branchId);
      assert.ok(exploreBranchA);
      assert.equal(exploreBranchA.premise, '路线甲：从楼后访客入口进入');
      assert.equal(exploreBranchA.slotId, resA.slot.slotId);
      assert.equal(exploreBranchA.assignedHarness?.harness, 'dsh');
      assert.equal(exploreBranchA.exploreMode, 'directory_slot');
      assert.equal(JSON.stringify(treeReply.result).includes('thumbnailBase64'), false);

      // 3. bp.tree.list_slots (all & branch-filtered)
      const listAll = await env.router.handleCall({
        connId: 10,
        guestReqId: 'list-all',
        method: 'bp.tree.list_slots',
        params: { status: 'active' },
        agent: DSH_AGENT,
      });
      assert.equal(listAll.ok, true);
      assert.equal((listAll.result as { slots: ExplorationSlotPublicView[] }).slots.length, 3);
      assert.equal(JSON.stringify(listAll.result).includes('hostSlotDir'), false);

      const listFiltered = await env.router.handleCall({
        connId: 11,
        guestReqId: 'list-b',
        method: 'bp.tree.list_slots',
        params: { branchId: resB.branchId },
        agent: CLAUDE_AGENT,
      });
      assert.equal(listFiltered.ok, true);
      assert.equal((listFiltered.result as { slots: ExplorationSlotPublicView[] }).slots.length, 1);
      assert.equal(
        (listFiltered.result as { slots: ExplorationSlotPublicView[] }).slots[0]!.slotId,
        resB.slot.slotId,
      );

      // 4. bp.tree.compare (strips hostPath and draftRootPath)
      const compareReply = await env.router.handleCall({
        connId: 10,
        guestReqId: 'cmp-1',
        method: 'bp.tree.compare',
        params: { nodeIds: [env.seedNodeId], slotId: resA.slot.slotId },
        agent: DSH_AGENT,
      });
      assert.equal(compareReply.ok, true);
      const cmpJson = JSON.stringify(compareReply.result);
      assert.equal(cmpJson.includes('hostPath'), false);
      assert.equal(cmpJson.includes('draftRootPath'), false);

      // 5. bp.tree.propose_merge — MUST enforce requiresHumanConfirmation=true (even if handler tries false!)
      //    and MUST NOT mutate mainline file or advance liveHeadNodeId!
      env.setForceUnconfirmedMerge(true);
      const mergeReply = await env.router.handleCall({
        connId: 11,
        guestReqId: 'propose-1',
        method: 'bp.tree.propose_merge',
        params: {
          selectedNodeIds: [env.seedNodeId],
          instruction: '保留 A 的到达时间，取 B 的步行段',
        },
        agent: CLAUDE_AGENT,
      });
      assert.equal(mergeReply.ok, true);
      const mergePayload = mergeReply.result as {
        plan: MultiNodeMergePlan;
        status: string;
        requiresHumanConfirmation: boolean;
      };
      assert.equal(mergePayload.requiresHumanConfirmation, true);
      assert.equal(mergePayload.status, 'planned');
      assert.equal(JSON.stringify(mergePayload).includes('privateStagingDir'), false);
      // Verify mainline on disk AND liveHeadNodeId were NOT modified by propose_merge!
      assert.equal(fs.readFileSync(env.mainlineFile, 'utf8'), baselineMainlineContent);
      assert.equal(env.processTree.getPositions().liveHeadNodeId, baselineHeadNodeId);

      // 6. bp.tree.merge_status (by mergeId and listing activePlans, zero privateStagingDir)
      const statusOne = await env.router.handleCall({
        connId: 10,
        guestReqId: 'merge-status-1',
        method: 'bp.tree.merge_status',
        params: { mergeId: mergePayload.plan.mergeId },
        agent: DSH_AGENT,
      });
      assert.equal(statusOne.ok, true);
      assert.equal(
        (statusOne.result as { plan: MultiNodeMergePlan }).plan.mergeId,
        mergePayload.plan.mergeId,
      );
      assert.equal(JSON.stringify(statusOne.result).includes('privateStagingDir'), false);

      const statusList = await env.router.handleCall({
        connId: 12,
        guestReqId: 'merge-status-all',
        method: 'bp.tree.merge_status',
        params: {},
        agent: CODEX_AGENT,
      });
      assert.equal(statusList.ok, true);
      assert.equal(
        (statusList.result as { activePlans: MultiNodeMergePlan[] }).activePlans.length,
        1,
      );

      // 7. bp.tree.release_slot + parameter validation
      const missingPremise = await env.router.handleCall({
        connId: 10,
        guestReqId: 'bad-fork',
        method: 'bp.tree.fork_explore',
        params: {},
        agent: DSH_AGENT,
      });
      assert.equal(missingPremise.ok, false);
      assert.equal(missingPremise.code, 'INVALID_TARGET');

      const missingSlotId = await env.router.handleCall({
        connId: 10,
        guestReqId: 'bad-release',
        method: 'bp.tree.release_slot',
        params: {},
        agent: DSH_AGENT,
      });
      assert.equal(missingSlotId.ok, false);
      assert.equal(missingSlotId.code, 'INVALID_TARGET');

      const releaseC = await env.router.handleCall({
        connId: 12,
        guestReqId: 'rel-c',
        method: 'bp.tree.release_slot',
        params: {
          slotId: resC.slot.slotId,
          reason: 'exploration_complete',
          sealLabel: '丙方案封存',
        },
        agent: CODEX_AGENT,
      });
      assert.equal(releaseC.ok, true);
      assert.equal((releaseC.result as { slot: ExplorationSlotPublicView }).slot.status, 'released');
      assert.equal(
        (releaseC.result as { sealedNodeId?: string }).sealedNodeId,
        `sealed_${resC.slot.slotId}`,
      );
      assert.equal(JSON.stringify(releaseC.result).includes('hostSlotDir'), false);
    } finally {
      env.cleanup();
    }
  });

  it('supports backward-compatible bp.tree params.action sub-routing for all 6 methods + aliases and rejects unknown sub-actions', async () => {
    const env = createStage7RouterEnv();
    try {
      // 1. fork_explore & alias "explore"
      const rFork1 = await env.router.handleCall({
        connId: 20,
        guestReqId: 'sub-fork-1',
        method: 'bp.tree',
        params: { action: 'fork_explore', premise: '兼容子路由测试 A' },
        agent: DSH_AGENT,
      });
      assert.equal(rFork1.ok, true);
      const slot1 = (rFork1.result as { slot: ExplorationSlotPublicView }).slot;

      const rFork2 = await env.router.handleCall({
        connId: 21,
        guestReqId: 'sub-fork-2',
        method: 'bp.tree',
        params: { action: 'explore', premise: '兼容子路由测试 B' },
        agent: CLAUDE_AGENT,
      });
      assert.equal(rFork2.ok, true);
      const slot2 = (rFork2.result as { slot: ExplorationSlotPublicView }).slot;
      assert.notEqual(slot1.slotId, slot2.slotId);

      // 2. list_slots & alias "slots"
      for (const action of ['list_slots', 'slots']) {
        const res = await env.router.handleCall({
          connId: 20,
          guestReqId: `sub-${action}`,
          method: 'bp.tree',
          params: { action },
          agent: DSH_AGENT,
        });
        assert.equal(res.ok, true);
        assert.equal((res.result as { slots: ExplorationSlotPublicView[] }).slots.length, 2);
      }

      // 3. compare
      const rCompare = await env.router.handleCall({
        connId: 20,
        guestReqId: 'sub-compare',
        method: 'bp.tree',
        params: { action: 'compare', slotId: slot1.slotId },
        agent: DSH_AGENT,
      });
      assert.equal(rCompare.ok, true);
      assert.equal(JSON.stringify(rCompare.result).includes('hostPath'), false);

      // 4. propose_merge & alias "merge_propose" (still strictly requiresHumanConfirmation=true!)
      for (const action of ['propose_merge', 'merge_propose']) {
        const res = await env.router.handleCall({
          connId: 21,
          guestReqId: `sub-${action}`,
          method: 'bp.tree',
          params: { action, selectedNodeIds: [env.seedNodeId], instruction: '取 A 保留 B' },
          agent: CLAUDE_AGENT,
        });
        assert.equal(res.ok, true);
        assert.equal(
          (res.result as { requiresHumanConfirmation: boolean }).requiresHumanConfirmation,
          true,
        );
      }

      // 5. merge_status
      const rMergeStatus = await env.router.handleCall({
        connId: 20,
        guestReqId: 'sub-merge-status',
        method: 'bp.tree',
        params: { action: 'merge_status' },
        agent: DSH_AGENT,
      });
      assert.equal(rMergeStatus.ok, true);
      assert.equal(
        (rMergeStatus.result as { activePlans: MultiNodeMergePlan[] }).activePlans.length,
        2,
      );

      // 6. release_slot & alias "slot_release"
      const rRel1 = await env.router.handleCall({
        connId: 20,
        guestReqId: 'sub-rel-1',
        method: 'bp.tree',
        params: { action: 'release_slot', slotId: slot1.slotId },
        agent: DSH_AGENT,
      });
      assert.equal(rRel1.ok, true);
      assert.equal((rRel1.result as { slot: ExplorationSlotPublicView }).slot.status, 'released');

      const rRel2 = await env.router.handleCall({
        connId: 21,
        guestReqId: 'sub-rel-2',
        method: 'bp.tree',
        params: { action: 'slot_release', slotId: slot2.slotId },
        agent: CLAUDE_AGENT,
      });
      assert.equal(rRel2.ok, true);
      assert.equal((rRel2.result as { slot: ExplorationSlotPublicView }).slot.status, 'released');

      // 7. Unsupported sub-action (e.g. attempting direct commit) fails closed with INVALID_TARGET
      const rBad = await env.router.handleCall({
        connId: 20,
        guestReqId: 'sub-bad',
        method: 'bp.tree',
        params: { action: 'commit_merge_directly' },
        agent: DSH_AGENT,
      });
      assert.equal(rBad.ok, false);
      assert.equal(rBad.code, 'INVALID_TARGET');
    } finally {
      env.cleanup();
    }
  });

  it('enforces exploration policy toggle, concurrency & per-task branch quotas, multi-harness switch, and source grant revocation', async () => {
    const env = createStage7RouterEnv({
      initialPolicy: {
        enabled: false,
        maxConcurrentSlots: 2,
        maxBranchesPerTask: 3,
        allowMultiHarnessParallel: true,
      },
    });
    try {
      // 1. Policy enabled=false blocks both direct bp.tree.fork_explore and bp.tree sub-route
      const blockedDirect = await env.router.handleCall({
        connId: 30,
        guestReqId: 'pol-off-1',
        method: 'bp.tree.fork_explore',
        params: { premise: 'blocked when disabled', taskId: 'task-q' },
        agent: DSH_AGENT,
      });
      assert.equal(blockedDirect.ok, false);
      assert.equal(blockedDirect.code, 'EXPLORATION_DISABLED');

      const blockedSub = await env.router.handleCall({
        connId: 30,
        guestReqId: 'pol-off-2',
        method: 'bp.tree',
        params: { action: 'explore', premise: 'blocked via subroute', taskId: 'task-q' },
        agent: DSH_AGENT,
      });
      assert.equal(blockedSub.ok, false);
      assert.equal(blockedSub.code, 'EXPLORATION_DISABLED');
      assert.equal(env.getSlots().length, 0);

      // 2. Enable exploration with maxConcurrentSlots=2 & maxBranchesPerTask=3
      env.setPolicy({ enabled: true });

      const s1 = await env.router.handleCall({
        connId: 30,
        guestReqId: 'quota-1',
        method: 'bp.tree.fork_explore',
        params: { premise: 'slot #1', taskId: 'task-q' },
        agent: DSH_AGENT,
      });
      assert.equal(s1.ok, true);
      const slot1Id = (s1.result as { slot: ExplorationSlotPublicView }).slot.slotId;

      // Test allowMultiHarnessParallel=false blocks second distinct harness while slot #1 is active
      env.setPolicy({ allowMultiHarnessParallel: false });
      const blockedMulti = await env.router.handleCall({
        connId: 31,
        guestReqId: 'multi-off',
        method: 'bp.tree.fork_explore',
        params: { premise: 'second harness blocked', taskId: 'task-q' },
        agent: CLAUDE_AGENT,
      });
      assert.equal(blockedMulti.ok, false);
      assert.equal(blockedMulti.code, 'MULTI_HARNESS_PARALLEL_DISABLED');

      // Re-enable multi-harness parallel -> claude-code acquires slot #2
      env.setPolicy({ allowMultiHarnessParallel: true });
      const s2 = await env.router.handleCall({
        connId: 31,
        guestReqId: 'quota-2',
        method: 'bp.tree.fork_explore',
        params: { premise: 'slot #2', taskId: 'task-q' },
        agent: CLAUDE_AGENT,
      });
      assert.equal(s2.ok, true);
      const slot2Id = (s2.result as { slot: ExplorationSlotPublicView }).slot.slotId;

      // 3rd concurrent slot exceeds maxConcurrentSlots=2 -> rejected
      const s3Blocked = await env.router.handleCall({
        connId: 32,
        guestReqId: 'quota-3-blocked',
        method: 'bp.tree.fork_explore',
        params: { premise: 'slot #3 concurrent overflow', taskId: 'task-q' },
        agent: CODEX_AGENT,
      });
      assert.equal(s3Blocked.ok, false);
      assert.equal(s3Blocked.code, 'MAX_CONCURRENT_SLOTS_EXCEEDED');

      // Release slot #1 -> codex can now claim branch #3 of 3
      const rel1 = await env.router.handleCall({
        connId: 30,
        guestReqId: 'quota-rel-1',
        method: 'bp.tree.release_slot',
        params: { slotId: slot1Id },
        agent: DSH_AGENT,
      });
      assert.equal(rel1.ok, true);

      const s3Ok = await env.router.handleCall({
        connId: 32,
        guestReqId: 'quota-3-ok',
        method: 'bp.tree.fork_explore',
        params: { premise: 'slot #3 after release', taskId: 'task-q' },
        agent: CODEX_AGENT,
      });
      assert.equal(s3Ok.ok, true);

      // Release slot #2 -> attempt 4th branch on same taskId -> exceeds maxBranchesPerTask=3!
      await env.router.handleCall({
        connId: 31,
        guestReqId: 'quota-rel-2',
        method: 'bp.tree.release_slot',
        params: { slotId: slot2Id },
        agent: CLAUDE_AGENT,
      });
      const s4TaskLimit = await env.router.handleCall({
        connId: 30,
        guestReqId: 'quota-4-task-limit',
        method: 'bp.tree.fork_explore',
        params: { premise: 'branch #4 over task cap', taskId: 'task-q' },
        agent: DSH_AGENT,
      });
      assert.equal(s4TaskLimit.ok, false);
      assert.equal(s4TaskLimit.code, 'MAX_BRANCHES_PER_TASK_EXCEEDED');

      // 3. Revoke source grant -> all subsequent fork/compare/propose_merge/release on revoked grant/slot fail with GRANT_REVOKED!
      const slot3Id = (s3Ok.result as { slot: ExplorationSlotPublicView }).slot.slotId;
      env.revokeGrant('grant-main');

      const forkAfterRevoke = await env.router.handleCall({
        connId: 30,
        guestReqId: 'rev-fork',
        method: 'bp.tree.fork_explore',
        params: { premise: 'new fork on revoked grant', taskId: 'task-new' },
        agent: DSH_AGENT,
      });
      assert.equal(forkAfterRevoke.ok, false);
      assert.equal(forkAfterRevoke.code, 'GRANT_REVOKED');

      const compareRevoked = await env.router.handleCall({
        connId: 32,
        guestReqId: 'rev-cmp',
        method: 'bp.tree.compare',
        params: { slotId: slot3Id },
        agent: CODEX_AGENT,
      });
      assert.equal(compareRevoked.ok, false);
      assert.equal(compareRevoked.code, 'GRANT_REVOKED');

      const mergeRevoked = await env.router.handleCall({
        connId: 32,
        guestReqId: 'rev-merge',
        method: 'bp.tree.propose_merge',
        params: { selectedNodeIds: [env.seedNodeId], instruction: 'should fail after revoke' },
        agent: CODEX_AGENT,
      });
      assert.equal(mergeRevoked.ok, false);
      assert.equal(mergeRevoked.code, 'GRANT_REVOKED');

      const releaseRevoked = await env.router.handleCall({
        connId: 32,
        guestReqId: 'rev-rel',
        method: 'bp.tree.release_slot',
        params: { slotId: slot3Id },
        agent: CODEX_AGENT,
      });
      assert.equal(releaseRevoked.ok, false);
      assert.equal(releaseRevoked.code, 'GRANT_REVOKED');
    } finally {
      env.cleanup();
    }
  });

  it('enforces Human privacy blinding, Paused blocking, mid-flight takeover post-check race abort, and RECOVERY_REQUIRED gate across direct bp.tree.* and bp.tree sub-routes', async () => {
    const env = createStage7RouterEnv();
    try {
      // Seed one active slot while Agent holds the floor
      const initFork = await env.router.handleCall({
        connId: 40,
        guestReqId: 'seed-slot',
        method: 'bp.tree.fork_explore',
        params: { premise: 'pre-takeover slot' },
        agent: DSH_AGENT,
      });
      assert.equal(initFork.ok, true);
      const activeSlotId = (initFork.result as { slot: ExplorationSlotPublicView }).slot.slotId;

      // 1. RECOVERY_REQUIRED blocks fork_explore & propose_merge (both direct and via bp.tree sub-route)
      env.setRecoveryRequired(true);
      const recChecks: Array<{ method: 'bp.tree.fork_explore' | 'bp.tree.propose_merge' | 'bp.tree'; params: Record<string, unknown> }> = [
        { method: 'bp.tree.fork_explore', params: { premise: 'blocked by recovery' } },
        { method: 'bp.tree', params: { action: 'fork_explore', premise: 'blocked by recovery' } },
        { method: 'bp.tree.propose_merge', params: { selectedNodeIds: [env.seedNodeId], instruction: 'blocked' } },
        { method: 'bp.tree', params: { action: 'propose_merge', selectedNodeIds: [env.seedNodeId], instruction: 'blocked' } },
      ];
      for (const [idx, check] of recChecks.entries()) {
        const res = await env.router.handleCall({
          connId: 40,
          guestReqId: `rec-${idx}`,
          method: check.method,
          params: check.params,
          agent: DSH_AGENT,
        });
        assert.equal(res.ok, false);
        assert.equal(res.code, 'RECOVERY_REQUIRED');
      }
      env.setRecoveryRequired(false);

      // 2. Human takeover blinds/blocks ALL 6 direct bp.tree.* RPCs AND ALL bp.tree sub-routes with 0 handler invocations!
      env.controller.beginHumanTakeover();
      assert.equal(env.controller.getFloorSnapshot().state, 'Human');
      const invocationsBeforeHuman = env.getHandlerInvocationCount();

      const humanCases: Array<{
        method: (typeof GUEST_CALL_METHODS)[number];
        params: Record<string, unknown>;
        expectedCode: 'HUMAN_ACTIVE' | 'OBSERVATION_BLOCKED';
      }> = [
        { method: 'bp.tree', params: {}, expectedCode: 'OBSERVATION_BLOCKED' },
        { method: 'bp.tree.fork_explore', params: { premise: 'nope' }, expectedCode: 'HUMAN_ACTIVE' },
        { method: 'bp.tree.list_slots', params: {}, expectedCode: 'OBSERVATION_BLOCKED' },
        { method: 'bp.tree.compare', params: { slotId: activeSlotId }, expectedCode: 'OBSERVATION_BLOCKED' },
        { method: 'bp.tree.propose_merge', params: { selectedNodeIds: [env.seedNodeId] }, expectedCode: 'HUMAN_ACTIVE' },
        { method: 'bp.tree.merge_status', params: {}, expectedCode: 'OBSERVATION_BLOCKED' },
        { method: 'bp.tree.release_slot', params: { slotId: activeSlotId }, expectedCode: 'HUMAN_ACTIVE' },
        // Backward-compatible sub-routes MUST also block with the delegated method's exact error code!
        { method: 'bp.tree', params: { action: 'fork_explore', premise: 'nope' }, expectedCode: 'OBSERVATION_BLOCKED' },
        { method: 'bp.tree', params: { action: 'list_slots' }, expectedCode: 'OBSERVATION_BLOCKED' },
        { method: 'bp.tree', params: { action: 'propose_merge', selectedNodeIds: [env.seedNodeId] }, expectedCode: 'OBSERVATION_BLOCKED' },
        { method: 'bp.tree', params: { action: 'release_slot', slotId: activeSlotId }, expectedCode: 'OBSERVATION_BLOCKED' },
      ];
      for (const [idx, c] of humanCases.entries()) {
        const res = await env.router.handleCall({
          connId: 40,
          guestReqId: `human-${idx}`,
          method: c.method,
          params: c.params,
          agent: DSH_AGENT,
        });
        assert.equal(res.ok, false, `Expected ${c.method} (${JSON.stringify(c.params)}) to fail during Human`);
        assert.equal(res.code, c.expectedCode);
      }
      assert.equal(
        env.getHandlerInvocationCount(),
        invocationsBeforeHuman,
        'No exploration handler may be called while floor is Human',
      );

      // 3. Paused floor state blocks ALL bp.tree.* methods with VM_PAUSED and 0 handler invocations
      env.controller.onVmPaused();
      assert.equal(env.controller.getFloorSnapshot().state, 'Paused');
      const invocationsBeforePaused = env.getHandlerInvocationCount();
      for (const [idx, method] of [
        'bp.tree',
        'bp.tree.fork_explore',
        'bp.tree.list_slots',
        'bp.tree.compare',
        'bp.tree.propose_merge',
        'bp.tree.merge_status',
        'bp.tree.release_slot',
      ].entries()) {
        const res = await env.router.handleCall({
          connId: 40,
          guestReqId: `paused-${idx}`,
          method: method as (typeof GUEST_CALL_METHODS)[number],
          params: { premise: 'nope', slotId: activeSlotId },
          agent: CLAUDE_AGENT,
        });
        assert.equal(res.ok, false);
        assert.equal(res.code, 'VM_PAUSED');
      }
      assert.equal(env.getHandlerInvocationCount(), invocationsBeforePaused);

      // 4. Resume floor from Paused -> ack delta -> verify mid-flight Human takeover post-check race!
      env.controller.onVmResumedFromPause();
      const ackRes = await env.router.handleCall({
        connId: 40,
        guestReqId: 'ack-after-hb',
        method: 'bp.ack',
        params: { all: true },
        agent: DSH_AGENT,
      });
      assert.equal(ackRes.ok, true);
      assert.equal(env.controller.getFloorSnapshot().state, 'Agent');

      // Trigger Human takeover mid-flight while `bp.tree.list_slots` and `bp.tree.propose_merge` are awaiting async handlers!
      env.setAsyncHook(async () => {
        env.controller.beginHumanTakeover();
      });

      const raceRead = await env.router.handleCall({
        connId: 40,
        guestReqId: 'race-list',
        method: 'bp.tree.list_slots',
        params: {},
        agent: DSH_AGENT,
      });
      assert.equal(raceRead.ok, false);
      assert.equal(raceRead.code, 'OBSERVATION_BLOCKED');

      // Handback again and test mid-flight takeover on write method `bp.tree.propose_merge`
      env.setAsyncHook(null);
      await env.controller.completeHumanHandoff();
      await env.router.handleCall({
        connId: 40,
        guestReqId: 'ack-after-hb-2',
        method: 'bp.ack',
        params: { all: true },
        agent: CLAUDE_AGENT,
      });

      env.setAsyncHook(async () => {
        env.controller.beginHumanTakeover();
      });
      const raceWrite = await env.router.handleCall({
        connId: 41,
        guestReqId: 'race-merge',
        method: 'bp.tree.propose_merge',
        params: { selectedNodeIds: [env.seedNodeId], instruction: 'mid-flight takeover race' },
        agent: CLAUDE_AGENT,
      });
      assert.equal(raceWrite.ok, false);
      assert.equal(raceWrite.code, 'HUMAN_ACTIVE');
    } finally {
      env.cleanup();
    }
  });
});
