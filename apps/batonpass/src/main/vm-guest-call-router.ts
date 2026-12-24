/**
 * Stage 6A (#326) + Stage 6B Codex P0-2 / P1-2 / P1-3 / P1-5 (#332) + Stage 7 (#367):
 * Host-Side 26-Method Reverse RPC Router (`VmGuestCallRouter`)
 * for Guest-Inside Agent Enablement (`bp` CLI & `bp mcp`) over `AF_VSOCK:52910`.
 *
 * Security invariants:
 * - Strictly dispatches ONLY the 26 whitelisted `GUEST_CALL_METHODS` (`bp.*`), governed by an
 *   explicit unified `GUEST_CALL_ACCESS_POLICY` table.
 * - Backward-compatible `bp.tree` `params.action` sub-routing maps seamlessly to the exact same
 *   access gates and handlers as `bp.tree.{fork_explore,list_slots,compare,propose_merge,merge_status,release_slot}`.
 * - Enforces FloorArbiter privacy blinding & fail-closed pre/post checks (`Human` / `TakingOver` / `Paused`)
 *   across `bp.status`, `bp.context`, `bp.observe`, `bp.tree*`, `bp.act`, `bp.exec`, `bp.ack`,
 *   `bp.milestone`, AND all 6 `bp.relay.*` methods (Codex P0-2 / Appendix D).
 * - Anchors every `bp.ask` / `bp.ask_submit` / `bp.need_human` with live `BatonContextAnchor` (`originContext`, P1-2).
 * - Strictly separates host-verified `HumanDecisionStore` records (`verifiedDecisions`) from Agent-reported
 *   `agentNotes` on `bp.relay.create` (Codex P1-3).
 * - Strictly strips `thumbnailBase64`, `hostPath`, `hostSlotDir`, `privateStagingDir`, `draftRootPath`,
 *   and `trustedUiNonce` from all Guest responses.
 */

import type {
  AgentMergeStagingSlotPublicView,
  AgentSessionIdentity,
  BatonArtifactRef,
  BatonAskOption,
  BatonAskPreviewItem,
  BatonContextAnchor,
  BatonHandoffStatus,
  BatonRelayTarget,
  BpContextActiveMergeSlot,
  BpContextExplorationSummary,
  BpContextPayload,
  ExplorationPolicyConfig,
  ExplorationSlotPublicView,
  ExplorationSlotStatus,
  GuestCallMethod,
  GuestCallReplyPayload,
  HumanDecisionRecord,
  MultiNodeMergePlan,
  ProcessTreeNode,
  ProcessTreeState,
  VmActAction,
  VmActParams,
  VmExecParams,
  VmLifecycleState,
  VmObserveChannel,
  VmObserveParams,
} from '@batonpass/protocol';
import {
  BatonAskError,
  BatonAskManager,
  BatonPassIpcErrorResponse,
  BatonRelayError,
  BatonRelayStore,
  HumanDecisionStore,
  sanitizeAgentSessionIdentity,
  sanitizeTrajectoryText,
} from '@batonpass/core';
import {
  sanitizeOverlayText,
  type GuestAckParams,
  type VmAgentController,
} from './vm-agent-controller.js';

export const GUEST_MILESTONE_MIN_INTERVAL_MS = 5_000;

export type GuestCallAccessMode =
  | 'always'
  | 'blinded_when_human'
  | 'require_observe'
  | 'require_act'
  | 'require_relay_read'
  | 'require_relay_write'
  | 'require_vm_unpaused';

/**
 * Codex P0-2 + Stage 7 (#367) unified access-control matrix for all 26 whitelisted Guest->Host `bp.*` reverse RPCs.
 * Every `bp.relay.*` and `bp.tree.*` method fails closed during `Human` / `TakingOver` / `Paused` (pre- & post-check).
 */
export const GUEST_CALL_ACCESS_POLICY: Readonly<Record<GuestCallMethod, GuestCallAccessMode>> =
  Object.freeze({
    'bp.ping': 'always',
    'bp.status': 'blinded_when_human',
    'bp.context': 'blinded_when_human',
    'bp.observe': 'require_observe',
    'bp.act': 'require_act',
    'bp.exec': 'require_act',
    'bp.ack': 'require_observe',
    'bp.ask': 'require_vm_unpaused',
    'bp.ask_submit': 'require_vm_unpaused',
    'bp.ask_status': 'require_vm_unpaused',
    'bp.ask_cancel': 'require_vm_unpaused',
    'bp.need_human': 'require_vm_unpaused',
    'bp.tree': 'require_observe',
    'bp.tree.fork_explore': 'require_relay_write',
    'bp.tree.list_slots': 'require_observe',
    'bp.tree.compare': 'require_observe',
    'bp.tree.propose_merge': 'require_relay_write',
    'bp.tree.merge_status': 'require_observe',
    'bp.tree.release_slot': 'require_relay_write',
    'bp.milestone': 'require_act',
    'bp.relay.create': 'require_relay_write',
    'bp.relay.list': 'require_relay_read',
    'bp.relay.inspect': 'require_relay_read',
    'bp.relay.claim': 'require_relay_write',
    'bp.relay.complete': 'require_relay_write',
    'bp.relay.cancel': 'require_relay_write',
  });

const BP_TREE_ACTION_TO_METHOD: Readonly<Record<string, GuestCallMethod>> = Object.freeze({
  fork_explore: 'bp.tree.fork_explore',
  explore: 'bp.tree.fork_explore',
  list_slots: 'bp.tree.list_slots',
  slots: 'bp.tree.list_slots',
  compare: 'bp.tree.compare',
  propose_merge: 'bp.tree.propose_merge',
  merge_propose: 'bp.tree.propose_merge',
  merge_status: 'bp.tree.merge_status',
  release_slot: 'bp.tree.release_slot',
  slot_release: 'bp.tree.release_slot',
});

const FORBIDDEN_GUEST_EXPORT_KEYS = new Set([
  'hostPath',
  'hostSlotDir',
  'privateStagingDir',
  'draftRootPath',
  'thumbnailBase64',
  'trustedUiNonce',
]);

/** Recursively strips host-internal paths and private secrets before replying to any Guest RPC. */
export function stripHostSecretsForGuest<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripHostSecretsForGuest(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_GUEST_EXPORT_KEYS.has(k)) continue;
      out[k] = stripHostSecretsForGuest(v);
    }
    return out as T;
  }
  return value;
}

export interface GuestSanitizedTreeNode {
  nodeId: string;
  branchId: string;
  parentNodeId: string | null;
  mergeParentNodeIds?: string[];
  kind: ProcessTreeNode['kind'];
  nodeRole?: ProcessTreeNode['nodeRole'];
  slotId?: string;
  mergeSummary?: string;
  humanVerified?: boolean;
  label: string;
  note?: string;
  trigger: ProcessTreeNode['trigger'];
  seq: number;
  timestamp: number;
  changedFileCount: number;
  coreEventSummary?: string;
  keyFiles?: string[];
  agent?: AgentSessionIdentity;
}

export interface GuestSanitizedTreeBranch {
  branchId: string;
  label: string;
  parentBranchId: string | null;
  forkedFromNodeId: string | null;
  headNodeId: string | null;
  status: string;
  premise?: string;
  slotId?: string;
  assignedHarness?: AgentSessionIdentity;
  exploreMode?: 'single_file_candidate' | 'directory_slot';
  createdAt: number;
}

export interface GuestSanitizedTreeView {
  liveBranchId: string;
  liveBranchLabel: string;
  liveHeadNodeId: string | null;
  branches: GuestSanitizedTreeBranch[];
  recentNodes: GuestSanitizedTreeNode[];
}

/**
 * Produces a strictly sanitized read-only Process Tree projection for Guest agents:
 * strips `thumbnailBase64`, `sharedFolderSnapshots`, `hostPath`, and `draftRootPath`.
 */
export function sanitizeProcessTreeForGuest(pt: ProcessTreeState): GuestSanitizedTreeView {
  const activeBranches = pt.branches.filter((b) => b.status !== 'archived');
  const liveBranch = activeBranches.find((b) => b.branchId === pt.positions.liveBranchId);
  const branches: GuestSanitizedTreeBranch[] = activeBranches.map((b) => ({
    branchId: b.branchId,
    label: b.label,
    parentBranchId: b.parentBranchId,
    forkedFromNodeId: b.forkedFromNodeId,
    headNodeId: b.headNodeId,
    status: b.status,
    ...(b.premise ? { premise: b.premise } : {}),
    ...(b.slotId ? { slotId: b.slotId } : {}),
    ...(b.assignedHarness ? { assignedHarness: { ...b.assignedHarness } } : {}),
    ...(b.exploreMode ? { exploreMode: b.exploreMode } : {}),
    createdAt: b.createdAt,
  }));
  const recentNodes: GuestSanitizedTreeNode[] = pt.nodes.slice(-20).map((n) => ({
    nodeId: n.nodeId,
    branchId: n.branchId,
    parentNodeId: n.parentNodeId,
    ...(Array.isArray(n.mergeParentNodeIds) && n.mergeParentNodeIds.length > 0
      ? { mergeParentNodeIds: [...n.mergeParentNodeIds] }
      : {}),
    kind: n.kind,
    ...(n.nodeRole ? { nodeRole: n.nodeRole } : {}),
    ...(n.slotId ? { slotId: n.slotId } : {}),
    ...(n.mergeSummary ? { mergeSummary: n.mergeSummary } : {}),
    ...(n.humanVerified === true ? { humanVerified: true } : {}),
    label: n.label,
    ...(n.note ? { note: n.note } : {}),
    trigger: n.trigger,
    seq: n.seq,
    timestamp: n.timestamp,
    changedFileCount: n.changedFileCount,
    ...(n.coreEventSummary ? { coreEventSummary: n.coreEventSummary } : {}),
    ...(Array.isArray(n.keyFiles) && n.keyFiles.length > 0 ? { keyFiles: [...n.keyFiles] } : {}),
    ...(n.agent ? { agent: { ...n.agent } } : {}),
  }));
  return {
    liveBranchId: pt.positions.liveBranchId,
    liveBranchLabel: liveBranch?.label ?? pt.positions.liveBranchId,
    liveHeadNodeId: pt.positions.liveHeadNodeId,
    branches,
    recentNodes,
  };
}

export interface GuestMilestoneResult {
  nodeId: string;
  branchId: string;
  kind: ProcessTreeNode['kind'];
  label: string;
  note?: string;
  seq: number;
  timestamp: number;
  changedFileCount: number;
  agent?: AgentSessionIdentity;
}

export interface GuestExplorationHandlers {
  forkExplore(input: {
    baseNodeId?: string;
    premise: string;
    label?: string;
    sourceGrantId?: string;
    sourceMountName?: string;
    taskId?: string;
    ttlMs?: number;
    agent?: AgentSessionIdentity;
  }): Promise<{
    slot: ExplorationSlotPublicView;
    branchId: string;
    policy: ExplorationPolicyConfig;
  }>;
  listSlots(filter?: {
    status?: ExplorationSlotStatus | 'all';
    branchId?: string;
    includeReleased?: boolean;
    agent?: AgentSessionIdentity;
  }): Promise<{
    slots: ExplorationSlotPublicView[];
    policy: ExplorationPolicyConfig;
  }>;
  compareNodes(input: {
    nodeIds?: string[];
    fromNodeId?: string;
    toNodeId?: string;
    baseNodeId?: string;
    slotId?: string;
    includeStructuredDiffs?: boolean;
  }): Promise<Record<string, unknown>>;
  proposeMerge(input: {
    mergeId?: string;
    taskId?: string;
    selectedNodeIds?: string[];
    instruction?: string;
    summary?: string;
    submit?: boolean;
    agent?: AgentSessionIdentity;
  }): Promise<{
    plan?: Omit<MultiNodeMergePlan, 'privateStagingDir'>;
    slot?: AgentMergeStagingSlotPublicView;
    status: string;
    requiresHumanConfirmation: true;
  }>;
  getMergeStatus(input: {
    mergeId?: string;
  }): Promise<{
    plan?: Omit<MultiNodeMergePlan, 'privateStagingDir'> | null;
    activePlans?: Array<Omit<MultiNodeMergePlan, 'privateStagingDir'>>;
  }>;
  releaseSlot(input: {
    slotId: string;
    slotLeaseId?: string;
    reason?: string;
    sealCheckpoint?: boolean;
    sealLabel?: string;
    agent?: AgentSessionIdentity;
  }): Promise<{
    slot: ExplorationSlotPublicView;
    sealedNodeId?: string;
    sealError?: string;
    sealFailed?: boolean;
  }>;
}

export interface VmGuestCallRouterDeps {
  agentController: VmAgentController;
  askManager: BatonAskManager;
  relayStore: BatonRelayStore;
  humanDecisionStore?: HumanDecisionStore;
  explorationHandlers?: GuestExplorationHandlers;
  getVmState: () => VmLifecycleState;
  getProcessTreeSnapshot: () => ProcessTreeState;
  isRecoveryRequired: () => boolean;
  onRequestTakeover: () => Promise<void> | void;
  captureMilestone: (opts: {
    label: string;
    note?: string;
    agent?: AgentSessionIdentity;
  }) => Promise<GuestMilestoneResult>;
  onStateChanged?: () => void;
  now?: () => number;
  milestoneMinIntervalMs?: number;
}

export interface IncomingGuestCall {
  connId: number;
  guestReqId: string;
  method: GuestCallMethod;
  params: Record<string, unknown>;
  agent?: AgentSessionIdentity;
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function asStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((s) => s.trim());
  return out.length > 0 ? out : undefined;
}

function parseTimeoutMs(params: Record<string, unknown>): number | undefined {
  const direct = asNumber(params.timeoutMs);
  if (direct !== undefined) return Math.floor(direct);
  const secs = asNumber(params.timeoutSec) ?? asNumber(params.timeoutSeconds) ?? asNumber(params.timeout);
  if (secs !== undefined) {
    // CLI flags like `--timeout 300` pass seconds; values > 3600 treated as ms defensively
    return secs > 3_600 ? Math.floor(secs) : Math.floor(secs * 1_000);
  }
  return undefined;
}

function resolveCallerAgent(
  params: Record<string, unknown>,
  frameAgent: AgentSessionIdentity | undefined,
  fallbackId = 'guest-cli',
): AgentSessionIdentity {
  const fromParam =
    params.agent && typeof params.agent === 'object' && !Array.isArray(params.agent)
      ? sanitizeAgentSessionIdentity(params.agent as Partial<AgentSessionIdentity>)
      : params.fromAgent && typeof params.fromAgent === 'object' && !Array.isArray(params.fromAgent)
        ? sanitizeAgentSessionIdentity(params.fromAgent as Partial<AgentSessionIdentity>)
        : undefined;
  return (
    fromParam ??
    sanitizeAgentSessionIdentity(frameAgent) ?? {
      agentId: fallbackId,
      harness: 'guest',
    }
  );
}

function parseRelayTarget(params: Record<string, unknown>): BatonRelayTarget | undefined {
  const rawObj =
    params.target && typeof params.target === 'object' && !Array.isArray(params.target)
      ? (params.target as Record<string, unknown>)
      : {};
  const harness = asString(rawObj.harness) ?? asString(params.toHarness) ?? asString(params.targetHarness);
  const role = asString(rawObj.role) ?? asString(params.toRole) ?? asString(params.targetRole);
  const agentId = asString(rawObj.agentId) ?? asString(params.toAgent) ?? asString(params.targetAgentId);
  const model = asString(rawObj.model) ?? asString(params.toModel) ?? asString(params.targetModel);
  if (!harness && !role && !agentId && !model) return undefined;
  return {
    ...(harness ? { harness } : {}),
    ...(role ? { role } : {}),
    ...(agentId ? { agentId } : {}),
    ...(model ? { model } : {}),
  };
}

function parseArtifactsInput(
  raw: unknown,
): ReadonlyArray<string | (Partial<BatonArtifactRef> & { hostPath?: unknown })> | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw as ReadonlyArray<string | (Partial<BatonArtifactRef> & { hostPath?: unknown })>;
}

function mergeUniqueStrings(primary: readonly string[], secondary: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of [primary, secondary]) {
    for (const raw of list) {
      const clean = sanitizeTrajectoryText(raw, 240);
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function mapDispatchError(err: unknown): { code: string; error: string } {
  if (err instanceof BatonAskError) {
    return { code: err.code, error: err.message };
  }
  if (err instanceof BatonRelayError) {
    return { code: err.code, error: err.message };
  }
  if (err instanceof BatonPassIpcErrorResponse) {
    return {
      code: typeof err.errorCode === 'string' && err.errorCode ? err.errorCode : 'IPC_ERROR',
      error: err.message,
    };
  }
  if (err && typeof err === 'object') {
    const obj = err as { code?: unknown; message?: unknown };
    return {
      code: typeof obj.code === 'string' && obj.code ? obj.code : 'INTERNAL_ERROR',
      error: typeof obj.message === 'string' && obj.message ? obj.message : String(err),
    };
  }
  return { code: 'INTERNAL_ERROR', error: String(err) };
}

export class VmGuestCallRouter {
  private readonly deps: VmGuestCallRouterDeps;
  private readonly now: () => number;
  private readonly milestoneMinIntervalMs: number;
  private lastMilestoneAt = 0;
  private readonly needHumanAborts = new Map<string, AbortController>();

  constructor(deps: VmGuestCallRouterDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.milestoneMinIntervalMs =
      typeof deps.milestoneMinIntervalMs === 'number' && deps.milestoneMinIntervalMs >= 0
        ? deps.milestoneMinIntervalMs
        : GUEST_MILESTONE_MIN_INTERVAL_MS;
  }

  getCurrentContextAnchor(): BatonContextAnchor {
    const pt = this.deps.getProcessTreeSnapshot();
    const timeline = this.deps.agentController.getTimelineState();
    const counts = this.deps.agentController.getTimelineCounts();
    return {
      branchId: pt.positions.liveBranchId,
      anchorNodeId: pt.positions.liveHeadNodeId,
      workspaceRevision: timeline.workspaceRevision ?? counts.workspaceRevision ?? 0,
    };
  }

  private assertAccessAllowed(method: GuestCallMethod): void {
    const mode = GUEST_CALL_ACCESS_POLICY[method];
    if (mode === 'always' || mode === 'blinded_when_human') {
      return;
    }
    const vmState = this.deps.getVmState();
    const floor = this.deps.agentController.getFloorSnapshot();

    if (mode === 'require_vm_unpaused') {
      if (vmState !== 'running') {
        throw Object.assign(new Error(`Isolated macOS VM is not running (state=${vmState})`), {
          code: 'VM_UNAVAILABLE',
        });
      }
      if (floor.state === 'Paused') {
        throw Object.assign(new Error(`Method "${method}" blocked while VM floor is Paused`), {
          code: 'VM_PAUSED',
        });
      }
      return;
    }

    if (mode === 'require_relay_read' || mode === 'require_relay_write') {
      if (vmState === 'paused' || floor.state === 'Paused') {
        throw Object.assign(new Error(`Relay method "${method}" blocked while VM floor is Paused`), {
          code: 'VM_PAUSED',
        });
      }
      if (!floor.canAgentObserve || floor.state === 'Human' || floor.state === 'TakingOver') {
        throw Object.assign(
          new Error(`Relay method "${method}" blocked while floor is "${floor.state}"`),
          {
            code: mode === 'require_relay_write' ? 'HUMAN_ACTIVE' : 'OBSERVATION_BLOCKED',
          },
        );
      }
      return;
    }

    if (mode === 'require_observe') {
      if (vmState === 'paused' || floor.state === 'Paused') {
        throw Object.assign(new Error(`Method "${method}" blocked while VM floor is Paused`), {
          code: 'VM_PAUSED',
        });
      }
      if (!floor.canAgentObserve) {
        throw Object.assign(
          new Error(`Method "${method}" blocked while floor is "${floor.state}"`),
          { code: 'OBSERVATION_BLOCKED' },
        );
      }
    }
  }

  /**
   * Stage 7.3 Q4 guard: write/dispatch tree operations (`bp.tree.fork_explore`, `propose_merge`,
   * `release_slot`) require `floor.canAgentAct` (blocking `Reconciling` in addition to
   * `Human`/`TakingOver`/`Paused`) and bind the originating `floor.epoch`.
   */
  private assertTreeWriteActAllowed(method: GuestCallMethod): number {
    this.assertAccessAllowed(method);
    const floor = this.deps.agentController.getFloorSnapshot();
    if (!floor.canAgentAct) {
      const code =
        floor.state === 'Human' || floor.state === 'TakingOver'
          ? 'HUMAN_ACTIVE'
          : floor.state === 'Paused'
            ? 'VM_PAUSED'
            : 'FLOOR_PREEMPTED';
      throw Object.assign(
        new Error(`Write method "${method}" requires canAgentAct (current floor="${floor.state}")`),
        { code },
      );
    }
    return floor.epoch;
  }

  private assertTreeWriteEpochUnchanged(method: GuestCallMethod, expectedEpoch: number): void {
    this.assertAccessAllowed(method);
    const floor = this.deps.agentController.getFloorSnapshot();
    if (!floor.canAgentAct) {
      const code =
        floor.state === 'Human' || floor.state === 'TakingOver'
          ? 'HUMAN_ACTIVE'
          : floor.state === 'Paused'
            ? 'VM_PAUSED'
            : 'FLOOR_PREEMPTED';
      throw Object.assign(
        new Error(`Write method "${method}" invalidated because floor entered "${floor.state}"`),
        { code },
      );
    }
    if (floor.epoch !== expectedEpoch) {
      throw Object.assign(
        new Error(
          `Write method "${method}" rejected late response after floor epoch advanced (${expectedEpoch} -> ${floor.epoch})`,
        ),
        { code: 'FLOOR_EPOCH_CHANGED' },
      );
    }
  }

  handleCancel(guestReqId: string): boolean {
    if (!guestReqId) return false;
    let cancelled = this.deps.askManager.cancelByGuestReqId(guestReqId, 'guest_cancel');
    const abortCtrl = this.needHumanAborts.get(guestReqId);
    if (abortCtrl) {
      this.needHumanAborts.delete(guestReqId);
      abortCtrl.abort();
      cancelled = true;
    }
    return cancelled;
  }

  cancelAll(reason = 'vm_stopped'): void {
    this.deps.askManager.cancelAll(reason);
    for (const ctrl of this.needHumanAborts.values()) {
      try {
        ctrl.abort();
      } catch {}
    }
    this.needHumanAborts.clear();
  }

  async handleCall(call: IncomingGuestCall): Promise<GuestCallReplyPayload> {
    const { connId, guestReqId } = call;
    try {
      const result = await this.dispatchMethod(call);
      return {
        connId,
        guestReqId,
        ok: true,
        result,
      };
    } catch (err) {
      const mapped = mapDispatchError(err);
      return {
        connId,
        guestReqId,
        ok: false,
        code: mapped.code,
        error: mapped.error,
      };
    }
  }

  private async dispatchMethod(call: IncomingGuestCall): Promise<unknown> {
    const { method, params, guestReqId } = call;
    const cleanAgent = sanitizeAgentSessionIdentity(call.agent);

    // Unified pre-dispatch access gate across all 20 methods (Codex P0-2)
    if (method !== 'bp.observe' && method !== 'bp.ack') {
      this.assertAccessAllowed(method);
    }

    switch (method) {
      case 'bp.ping': {
        const floor = this.deps.agentController.getFloorSnapshot();
        return {
          ok: true,
          pong: true,
          hostPid: process.pid,
          vmState: this.deps.getVmState(),
          floorState: floor.state,
        };
      }

      case 'bp.status': {
        return await this.deps.agentController.handleGuestStatus(cleanAgent);
      }

      case 'bp.context': {
        const pt = this.deps.getProcessTreeSnapshot();
        const guestTree = sanitizeProcessTreeForGuest(pt);
        const pendingAsk = this.deps.askManager.getPendingSummary().active;
        const relays = this.deps.relayStore.getSummary();
        const taskId = asString(params.taskId);
        const grouped = this.deps.humanDecisionStore?.getGroupedForContext({
          branchId: guestTree.liveBranchId,
          ...(taskId ? { taskId } : {}),
          includePermanent: true,
          now: this.now(),
          limit: 24,
        }) ?? {
          verifiedConfirmed: [],
          observedOnly: [],
          attentionRequired: [],
        };
        const treeForCtx: BpContextPayload['processTree'] = {
          liveBranchId: guestTree.liveBranchId,
          liveBranchLabel: guestTree.liveBranchLabel,
          liveHeadNodeId: guestTree.liveHeadNodeId,
          recentNodes: pt.nodes.slice(-20).map((n) => ({
            ...n,
            thumbnailBase64: undefined,
            sharedFolderSnapshots: [],
          })),
        };
        // Stage 7.1: Inject sanitized exploration policy & active slot status ONLY when unblinded
        // (Codex P0-2 pre-check & post-check: strictly omitted during Human / TakingOver / Paused)
        let exploration: BpContextExplorationSummary | undefined;
        let activeMergeSlot: BpContextActiveMergeSlot | undefined;
        const floorBefore = this.deps.agentController.getFloorSnapshot();
        const vmStateBefore = this.deps.getVmState();
        const canExposeExploration = (
          fl: { state: string; canAgentObserve: boolean },
          vs: VmLifecycleState,
        ) =>
          fl.canAgentObserve &&
          fl.state !== 'Human' &&
          fl.state !== 'TakingOver' &&
          fl.state !== 'Paused' &&
          vs !== 'paused';
        if (this.deps.explorationHandlers && canExposeExploration(floorBefore, vmStateBefore)) {
          try {
            const [listed, mergeStatus] = await Promise.all([
              this.deps.explorationHandlers.listSlots({ includeReleased: false }),
              this.deps.explorationHandlers.getMergeStatus({}).catch(() => ({
                plan: null,
                activePlans: [],
              })),
            ]);
            const floorAfter = this.deps.agentController.getFloorSnapshot();
            const vmStateAfter = this.deps.getVmState();
            if (canExposeExploration(floorAfter, vmStateAfter)) {
              const activeSlotsRaw = (listed.slots ?? []).filter(
                (s) => s.status === 'active' || s.status === 'sealed',
              );
              exploration = stripHostSecretsForGuest({
                enabled: Boolean(listed.policy.enabled),
                activeSlotCount: activeSlotsRaw.length,
                maxConcurrentSlots: listed.policy.maxConcurrentSlots,
                maxBranchesPerTask: listed.policy.maxBranchesPerTask,
                allowMultiHarnessParallel: Boolean(listed.policy.allowMultiHarnessParallel),
                activeSlots: activeSlotsRaw.map((s) => ({
                  slotId: s.slotId,
                  branchId: s.branchId,
                  branchLabel: s.branchLabel,
                  guestPath: s.guestPath,
                  premise: s.premise,
                  ...(s.assignedHarness
                    ? { harness: s.assignedHarness.label || s.assignedHarness.harness }
                    : {}),
                })),
              });
              const candidatePlan =
                mergeStatus.plan?.agentMergeSlot &&
                (mergeStatus.plan.agentMergeSlot.status === 'open' ||
                  mergeStatus.plan.agentMergeSlot.status === 'agent_submitted' ||
                  mergeStatus.plan.agentMergeSlot.status === 'verified_ready')
                  ? mergeStatus.plan
                  : (mergeStatus.activePlans ?? []).find(
                      (p) =>
                        p.agentMergeSlot &&
                        (p.agentMergeSlot.status === 'open' ||
                          p.agentMergeSlot.status === 'agent_submitted' ||
                          p.agentMergeSlot.status === 'verified_ready'),
                    );
              if (candidatePlan?.agentMergeSlot) {
                const ms = candidatePlan.agentMergeSlot;
                activeMergeSlot = stripHostSecretsForGuest({
                  mergeId: ms.mergeId,
                  status: ms.status as 'open' | 'agent_submitted' | 'verified_ready',
                  instruction: ms.instruction || candidatePlan.instruction,
                  mountName: ms.mountName,
                  guestRootPath: ms.guestRootPath,
                  mergeBriefGuestPath:
                    ms.mergeBriefGuestPath ?? `${ms.guestRootPath}/inputs/MERGE_BRIEF.md`,
                  writableOutputGuestPath: ms.writableOutputGuestPath,
                  readOnlyInputPaths: { ...ms.readOnlyInputPaths },
                  expectedRelativeFiles: [...ms.expectedRelativeFiles],
                  submitHint: `bp_tree_propose_merge({ mergeId: "${ms.mergeId}", submit: true, summary: "<融合摘要>" })`,
                });
              }
            }
          } catch {
            // Optional exploration summary must never break bp.context
          }
        }
        return this.deps.agentController.handleGuestContext({
          processTree: treeForCtx,
          ...(exploration ? { exploration } : {}),
          ...(activeMergeSlot ? { activeMergeSlot } : {}),
          activeAsk: pendingAsk
            ? {
                askId: pendingAsk.askId,
                kind: pendingAsk.kind,
                question: pendingAsk.question,
                createdAt: pendingAsk.createdAt,
              }
            : null,
          relays,
          verifiedDecisions: grouped.verifiedConfirmed,
          observedDecisions: grouped.observedOnly,
          attentionDecisions: grouped.attentionRequired,
        });
      }

      case 'bp.observe': {
        const want = Array.isArray(params.want)
          ? (params.want.filter((w): w is VmObserveChannel => typeof w === 'string') as VmObserveChannel[])
          : undefined;
        const ackDirectiveIds = asStringArray(params.ackDirectiveIds ?? params.directiveIds);
        const ackDropIds = asStringArray(params.ackDropIds ?? params.dropIds);
        const ackCoEditIds = asStringArray(params.ackCoEditIds ?? params.coEditIds);
        const ackRewindId = asString(params.ackRewindId ?? params.rewindId);
        const obsParams: VmObserveParams = {
          ...(want !== undefined ? { want } : {}),
          ...(asNumber(params.maxWidth) !== undefined ? { maxWidth: asNumber(params.maxWidth) } : {}),
          ...(ackDirectiveIds ? { ackDirectiveIds } : {}),
          ...(ackDropIds ? { ackDropIds } : {}),
          ...(ackCoEditIds ? { ackCoEditIds } : {}),
          ...(ackRewindId ? { ackRewindId } : {}),
        };
        return await this.deps.agentController.handleGuestObserve(obsParams, cleanAgent);
      }

      case 'bp.act': {
        const actionCandidate =
          params.action && typeof params.action === 'object' && !Array.isArray(params.action)
            ? (params.action as VmActAction)
            : typeof params.kind === 'string'
              ? (params as unknown as VmActAction)
              : null;
        if (!actionCandidate) {
          throw Object.assign(new Error('Missing action object for bp.act'), {
            code: 'INVALID_TARGET',
          });
        }
        const ackDirectiveIds = asStringArray(params.ackDirectiveIds ?? params.directiveIds);
        const ackRewindId = asString(params.ackRewindId ?? params.rewindId);
        const actParams: Partial<VmActParams> & { action: VmActAction } = {
          action: actionCandidate,
          ...(asNumber(params.epoch) !== undefined ? { epoch: asNumber(params.epoch) } : {}),
          ...(asString(params.seatInstanceId) ? { seatInstanceId: asString(params.seatInstanceId) } : {}),
          ...(asNumber(params.workspaceRevision) !== undefined
            ? { workspaceRevision: asNumber(params.workspaceRevision) }
            : {}),
          ...(asString(params.idempotencyKey) ? { idempotencyKey: asString(params.idempotencyKey) } : {}),
          ...(ackDirectiveIds ? { ackDirectiveIds } : {}),
          ...(ackRewindId ? { ackRewindId } : {}),
        };
        return await this.deps.agentController.handleGuestAct(actParams, cleanAgent);
      }

      case 'bp.exec': {
        const command = asString(params.command) ?? '';
        const ackRewindId = asString(params.ackRewindId ?? params.rewindId);
        const execParams: Partial<VmExecParams> & { command: string } = {
          command,
          ...(asString(params.cwd) ? { cwd: asString(params.cwd) } : {}),
          ...(asNumber(params.timeoutMs) !== undefined ? { timeoutMs: asNumber(params.timeoutMs) } : {}),
          ...(asNumber(params.epoch) !== undefined ? { epoch: asNumber(params.epoch) } : {}),
          ...(asString(params.seatInstanceId) ? { seatInstanceId: asString(params.seatInstanceId) } : {}),
          ...(asNumber(params.workspaceRevision) !== undefined
            ? { workspaceRevision: asNumber(params.workspaceRevision) }
            : {}),
          ...(asString(params.idempotencyKey) ? { idempotencyKey: asString(params.idempotencyKey) } : {}),
          ...(ackRewindId ? { ackRewindId } : {}),
        };
        return await this.deps.agentController.handleGuestExec(execParams, cleanAgent);
      }

      case 'bp.ack': {
        const ackParams: GuestAckParams = {
          ...(params.all === true ? { all: true } : {}),
          ...(asNumber(params.deltaVersion) !== undefined
            ? { deltaVersion: asNumber(params.deltaVersion) }
            : {}),
          ...(asNumber(params.delta) !== undefined ? { delta: asNumber(params.delta) } : {}),
          ...(asString(params.seatInstanceId) ? { seatInstanceId: asString(params.seatInstanceId) } : {}),
          ...(asStringArray(params.directiveIds) ? { directiveIds: asStringArray(params.directiveIds) } : {}),
          ...(asStringArray(params.ackDirectiveIds)
            ? { ackDirectiveIds: asStringArray(params.ackDirectiveIds) }
            : {}),
          ...(asStringArray(params.dropIds) ? { dropIds: asStringArray(params.dropIds) } : {}),
          ...(asStringArray(params.ackDropIds) ? { ackDropIds: asStringArray(params.ackDropIds) } : {}),
          ...(asStringArray(params.coEditIds) ? { coEditIds: asStringArray(params.coEditIds) } : {}),
          ...(asStringArray(params.ackCoEditIds) ? { ackCoEditIds: asStringArray(params.ackCoEditIds) } : {}),
          ...(asString(params.rewindId) ? { rewindId: asString(params.rewindId) } : {}),
          ...(asString(params.ackRewindId) ? { ackRewindId: asString(params.ackRewindId) } : {}),
        };
        return await this.deps.agentController.handleGuestAck(ackParams);
      }

      case 'bp.ask': {
        const { promise } = this.enqueueChoiceAsk(guestReqId, params, cleanAgent);
        const response = await promise;
        if (response.status === 'takeover') {
          await this.deps.onRequestTakeover();
        }
        return response;
      }

      case 'bp.ask_submit': {
        const { ask, promise } = this.enqueueChoiceAsk(guestReqId, params, cleanAgent);
        // Non-blocking: ensure takeover action still fires if human later clicks `✋ 接管处理` on the async card
        void promise
          .then((res) => {
            if (res.status === 'takeover') {
              return this.deps.onRequestTakeover();
            }
          })
          .catch(() => {});
        return {
          askId: ask.askId,
          status: 'pending' as const,
          ...(ask.originContext ? { originContext: ask.originContext } : {}),
          createdAt: ask.createdAt,
          expiresAt: ask.expiresAt,
        };
      }

      case 'bp.ask_status': {
        const askId = asString(params.askId) ?? asString(params.id) ?? '';
        if (!askId) {
          throw new BatonAskError('INVALID_ASK', 'askId is required');
        }
        return this.deps.askManager.getAskStatus(askId);
      }

      case 'bp.ask_cancel': {
        const askId = asString(params.askId) ?? asString(params.id) ?? '';
        if (!askId) {
          throw new BatonAskError('INVALID_ASK', 'askId is required');
        }
        const reason = asString(params.reason);
        const cancelled = this.deps.askManager.cancelAskById(askId, reason);
        return {
          ok: true,
          askId,
          cancelled,
        };
      }

      case 'bp.need_human': {
        const reason = asString(params.reason) ?? asString(params.question) ?? '';
        const detail = asString(params.detail) ?? asString(params.description);
        const timeoutMs = parseTimeoutMs(params);
        const originContext = this.getCurrentContextAnchor();

        const abortCtrl = new AbortController();
        this.needHumanAborts.set(guestReqId, abortCtrl);
        try {
          const { ask, promise } = this.deps.askManager.enqueueAsk({
            guestReqId,
            kind: 'need_human',
            question: reason,
            ...(detail ? { detail } : {}),
            ...(cleanAgent ? { agent: cleanAgent } : {}),
            originContext,
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          });
          const askRes = await promise;
          if (askRes.status !== 'takeover') {
            return askRes;
          }
          if (abortCtrl.signal.aborted) {
            return {
              askId: askRes.askId,
              status: 'cancelled',
              ...(ask.originContext ? { originContext: ask.originContext } : {}),
              answeredAt: this.now(),
            };
          }
          await this.deps.onRequestTakeover();
          const remainingMs = Math.max(1_000, ask.expiresAt - this.now());
          const hb = await this.deps.agentController.waitForHumanHandback(
            remainingMs,
            abortCtrl.signal,
          );
          if (hb.status === 'handback') {
            return {
              askId: askRes.askId,
              status: 'answered',
              delta: hb.delta,
              ...(ask.originContext ? { originContext: ask.originContext } : {}),
              resolvedContext: this.getCurrentContextAnchor(),
              answeredAt: this.now(),
            };
          }
          return {
            askId: askRes.askId,
            status: hb.status === 'timeout' ? 'timeout' : 'cancelled',
            ...(ask.originContext ? { originContext: ask.originContext } : {}),
            answeredAt: this.now(),
          };
        } finally {
          this.needHumanAborts.delete(guestReqId);
        }
      }

      case 'bp.tree': {
        const subAction = asString(params.action);
        if (subAction) {
          const delegated = BP_TREE_ACTION_TO_METHOD[subAction.toLowerCase()];
          if (!delegated) {
            throw Object.assign(new Error(`Unsupported bp.tree sub-action: "${subAction}"`), {
              code: 'INVALID_TARGET',
            });
          }
          // Re-run unified access gate for the delegated method (e.g. fork_explore requires write access!)
          this.assertAccessAllowed(delegated);
          return await this.dispatchMethod({
            ...call,
            method: delegated,
          });
        }
        this.assertAccessAllowed('bp.tree');
        return sanitizeProcessTreeForGuest(this.deps.getProcessTreeSnapshot());
      }

      case 'bp.tree.fork_explore': {
        const dispatchEpoch = this.assertTreeWriteActAllowed('bp.tree.fork_explore');
        const handlers = this.requireExplorationHandlers('bp.tree.fork_explore');
        if (this.deps.isRecoveryRequired()) {
          throw Object.assign(
            new Error('Workspace recovery is required before opening new exploration slots'),
            { code: 'RECOVERY_REQUIRED' },
          );
        }
        const premise = sanitizeOverlayText(
          asString(params.premise) ?? asString(params.hypothesis) ?? asString(params.reason) ?? '',
          240,
        );
        if (!premise) {
          throw Object.assign(new Error('premise is required for bp.tree.fork_explore'), {
            code: 'INVALID_TARGET',
          });
        }
        const caller = resolveCallerAgent(params, cleanAgent);
        const ttlMs = asNumber(params.ttlMs);
        const res = await handlers.forkExplore({
          ...(asString(params.baseNodeId) ?? asString(params.fromNodeId) ?? asString(params.nodeId)
            ? {
                baseNodeId:
                  asString(params.baseNodeId) ??
                  asString(params.fromNodeId) ??
                  asString(params.nodeId),
              }
            : {}),
          premise,
          ...(asString(params.label) ? { label: sanitizeOverlayText(asString(params.label)!, 80) } : {}),
          ...(asString(params.sourceGrantId) ?? asString(params.grantId)
            ? { sourceGrantId: asString(params.sourceGrantId) ?? asString(params.grantId) }
            : {}),
          ...(asString(params.sourceMountName) ?? asString(params.mountName)
            ? { sourceMountName: asString(params.sourceMountName) ?? asString(params.mountName) }
            : {}),
          ...(asString(params.taskId) ? { taskId: asString(params.taskId) } : {}),
          ...(ttlMs !== undefined && ttlMs > 0 ? { ttlMs: Math.floor(ttlMs) } : {}),
          agent: caller,
        });
        this.assertTreeWriteEpochUnchanged('bp.tree.fork_explore', dispatchEpoch);
        this.deps.onStateChanged?.();
        return stripHostSecretsForGuest(res);
      }

      case 'bp.tree.list_slots': {
        const handlers = this.requireExplorationHandlers('bp.tree.list_slots');
        const statusRaw = asString(params.status) as ExplorationSlotStatus | 'all' | undefined;
        const res = await handlers.listSlots({
          ...(statusRaw ? { status: statusRaw } : {}),
          ...(asString(params.branchId) ? { branchId: asString(params.branchId) } : {}),
          ...(typeof params.includeReleased === 'boolean'
            ? { includeReleased: params.includeReleased }
            : {}),
          ...(cleanAgent ? { agent: cleanAgent } : {}),
        });
        this.assertAccessAllowed('bp.tree.list_slots');
        return stripHostSecretsForGuest(res);
      }

      case 'bp.tree.compare': {
        const handlers = this.requireExplorationHandlers('bp.tree.compare');
        const nodeIds = asStringArray(params.nodeIds ?? params.nodes);
        const res = await handlers.compareNodes({
          ...(nodeIds ? { nodeIds } : {}),
          ...(asString(params.fromNodeId) ?? asString(params.from)
            ? { fromNodeId: asString(params.fromNodeId) ?? asString(params.from) }
            : {}),
          ...(asString(params.toNodeId) ?? asString(params.to)
            ? { toNodeId: asString(params.toNodeId) ?? asString(params.to) }
            : {}),
          ...(asString(params.baseNodeId) ? { baseNodeId: asString(params.baseNodeId) } : {}),
          ...(asString(params.slotId) ? { slotId: asString(params.slotId) } : {}),
          ...(typeof params.includeStructuredDiffs === 'boolean'
            ? { includeStructuredDiffs: params.includeStructuredDiffs }
            : {}),
        });
        this.assertAccessAllowed('bp.tree.compare');
        return stripHostSecretsForGuest(res);
      }

      case 'bp.tree.propose_merge': {
        const dispatchEpoch = this.assertTreeWriteActAllowed('bp.tree.propose_merge');
        const handlers = this.requireExplorationHandlers('bp.tree.propose_merge');
        if (this.deps.isRecoveryRequired()) {
          throw Object.assign(
            new Error('Workspace recovery is required before proposing merges'),
            { code: 'RECOVERY_REQUIRED' },
          );
        }
        const caller = resolveCallerAgent(params, cleanAgent);
        const selectedNodeIds = asStringArray(params.selectedNodeIds ?? params.nodeIds ?? params.nodes);
        const res = await handlers.proposeMerge({
          ...(asString(params.mergeId) ? { mergeId: asString(params.mergeId) } : {}),
          ...(asString(params.taskId) ? { taskId: asString(params.taskId) } : {}),
          ...(selectedNodeIds ? { selectedNodeIds } : {}),
          ...(asString(params.instruction)
            ? { instruction: sanitizeOverlayText(asString(params.instruction)!, 400) }
            : {}),
          ...(asString(params.summary)
            ? { summary: sanitizeOverlayText(asString(params.summary)!, 400) }
            : {}),
          ...(typeof params.submit === 'boolean' ? { submit: params.submit } : {}),
          agent: caller,
        });
        this.assertTreeWriteEpochUnchanged('bp.tree.propose_merge', dispatchEpoch);
        this.deps.onStateChanged?.();
        return stripHostSecretsForGuest({
          ...res,
          requiresHumanConfirmation: true as const,
        });
      }

      case 'bp.tree.merge_status': {
        const handlers = this.requireExplorationHandlers('bp.tree.merge_status');
        const res = await handlers.getMergeStatus({
          ...(asString(params.mergeId) ? { mergeId: asString(params.mergeId) } : {}),
        });
        this.assertAccessAllowed('bp.tree.merge_status');
        return stripHostSecretsForGuest(res);
      }

      case 'bp.tree.release_slot': {
        const dispatchEpoch = this.assertTreeWriteActAllowed('bp.tree.release_slot');
        const handlers = this.requireExplorationHandlers('bp.tree.release_slot');
        const slotId = asString(params.slotId) ?? asString(params.id) ?? '';
        if (!slotId) {
          throw Object.assign(new Error('slotId is required for bp.tree.release_slot'), {
            code: 'INVALID_TARGET',
          });
        }
        const slotLeaseId = asString(params.slotLeaseId) ?? asString(params.leaseId);
        const caller = resolveCallerAgent(params, cleanAgent);
        const res = await handlers.releaseSlot({
          slotId,
          ...(slotLeaseId ? { slotLeaseId } : {}),
          ...(asString(params.reason)
            ? { reason: sanitizeOverlayText(asString(params.reason)!, 200) }
            : {}),
          ...(typeof params.sealCheckpoint === 'boolean'
            ? { sealCheckpoint: params.sealCheckpoint }
            : {}),
          ...(asString(params.sealLabel)
            ? { sealLabel: sanitizeOverlayText(asString(params.sealLabel)!, 80) }
            : {}),
          agent: caller,
        });
        this.assertTreeWriteEpochUnchanged('bp.tree.release_slot', dispatchEpoch);
        this.deps.onStateChanged?.();
        return stripHostSecretsForGuest(res);
      }

      case 'bp.milestone': {
        const label = sanitizeOverlayText(asString(params.label) ?? '', 80);
        if (!label) {
          throw Object.assign(new Error('Milestone label must be non-empty'), {
            code: 'INVALID_TARGET',
          });
        }
        const note = asString(params.note) ? sanitizeOverlayText(asString(params.note)!, 240) : undefined;
        return await this.createRateLimitedMilestone(label, note, cleanAgent);
      }

      case 'bp.relay.create': {
        const fromAgent = resolveCallerAgent(params, cleanAgent);
        const taskGoal = asString(params.taskGoal) ?? asString(params.goal) ?? '';
        const handoffSummary = asString(params.handoffSummary) ?? asString(params.summary) ?? '';
        const target = parseRelayTarget(params);
        const artifacts = parseArtifactsInput(params.artifacts);
        // Codex P1-3: NEVER trust Agent-supplied strings as human-verified decisions!
        // Caller-supplied strings (`agentNotes` or legacy `humanDecisions`) go strictly into `agentNotes`;
        // `verifiedDecisions` & `humanDecisions` are populated strictly from host-verified records + observed human edits!
        const callerAgentNotes = asStringArray(params.agentNotes) ?? [];
        const callerLegacyNotes = asStringArray(params.humanDecisions) ?? [];
        const mergedAgentNotes = mergeUniqueStrings(callerAgentNotes, callerLegacyNotes);
        const constraints = asStringArray(params.constraints);
        const openQuestions = asStringArray(params.openQuestions);
        const acceptanceCriteria = asStringArray(params.acceptanceCriteria);
        const ttlMs = asNumber(params.ttlMs);

        const pt = this.deps.getProcessTreeSnapshot();
        const liveBranchId = pt.positions.liveBranchId;
        let anchorNodeId = asString(params.anchorNodeId);
        if (params.sealMilestone === true) {
          const milestoneLabel = sanitizeOverlayText(`交棒节点 · ${taskGoal || 'Relay'}`, 80);
          const sealed = await this.createRateLimitedMilestone(
            milestoneLabel,
            handoffSummary ? sanitizeOverlayText(handoffSummary, 240) : undefined,
            fromAgent,
          );
          anchorNodeId = sealed.nodeId;
        }

        // Re-check floor access AFTER any async milestone capture (Codex P0-2 post-check)
        this.assertAccessAllowed('bp.relay.create');

        // M0-2: Strictly separate Verified Human Decisions, System-Observed Edits, and Attention Required!
        const taskId = asString(params.taskId);
        const grouped = this.deps.humanDecisionStore?.getGroupedForContext({
          branchId: liveBranchId,
          ...(taskId ? { taskId } : {}),
          includePermanent: true,
          now: this.now(),
          limit: 24,
        }) ?? {
          verifiedConfirmed: [],
          observedOnly: [],
          attentionRequired: [],
        };
        const verifiedDecisions = grouped.verifiedConfirmed;
        const observedDecisions: HumanDecisionRecord[] = [...grouped.observedOnly];
        const observedSummarySet = new Set(observedDecisions.map((d) => d.summary));
        const nowMs = this.now();
        let syntheticObservedIdx = 0;
        for (const edit of this.deps.agentController.getSessionPinnedHumanEdits()) {
          const clean = sanitizeTrajectoryText(edit, 240);
          if (!clean || observedSummarySet.has(clean)) continue;
          observedSummarySet.add(clean);
          syntheticObservedIdx += 1;
          observedDecisions.push({
            decisionId: `obs_edit_${nowMs}_${syntheticObservedIdx}`,
            source: 'human_edit',
            provenance: 'system_observed',
            summary: clean,
            branchId: liveBranchId,
            ...(anchorNodeId ? { anchorNodeId } : {}),
            ...(taskId ? { taskId } : {}),
            scope: 'this_branch',
            status: 'observed',
            createdAt: nowMs,
            updatedAt: nowMs,
          });
        }
        const attentionDecisions = grouped.attentionRequired;
        const hostVerifiedSummaries = mergeUniqueStrings(
          verifiedDecisions.map((d) => d.summary),
          [],
        );

        const baton = this.deps.relayStore.createBaton({
          taskGoal,
          handoffSummary,
          fromAgent,
          branchId: liveBranchId,
          ...(anchorNodeId ? { anchorNodeId } : {}),
          ...(target ? { target } : {}),
          ...(artifacts ? { artifacts } : {}),
          ...(hostVerifiedSummaries.length > 0 ? { humanDecisions: hostVerifiedSummaries } : {}),
          ...(verifiedDecisions.length > 0 ? { verifiedDecisions } : {}),
          ...(observedDecisions.length > 0 ? { observedDecisions } : {}),
          ...(attentionDecisions.length > 0 ? { attentionDecisions } : {}),
          ...(mergedAgentNotes.length > 0 ? { agentNotes: mergedAgentNotes } : {}),
          ...(constraints ? { constraints } : {}),
          ...(openQuestions ? { openQuestions } : {}),
          ...(acceptanceCriteria ? { acceptanceCriteria } : {}),
          ...(params.humanApprovalRequired === true ? { humanApprovalRequired: true } : {}),
          ...(ttlMs !== undefined ? { ttlMs } : {}),
        });
        this.deps.onStateChanged?.();
        return { baton };
      }

      case 'bp.relay.list': {
        const statusRaw = asString(params.status) as BatonHandoffStatus | undefined;
        const harness = asString(params.harness);
        const branchId = asString(params.branchId);
        const limit = asNumber(params.limit);
        const batons = this.deps.relayStore.listBatons({
          ...(statusRaw ? { status: statusRaw } : {}),
          ...(harness ? { harness } : {}),
          ...(branchId ? { branchId } : {}),
          ...(limit !== undefined ? { limit: Math.floor(limit) } : {}),
        });
        const summary = this.deps.relayStore.getSummary();
        this.assertAccessAllowed('bp.relay.list');
        return {
          batons,
          summary,
        };
      }

      case 'bp.relay.inspect': {
        const batonId = asString(params.batonId) ?? asString(params.id) ?? '';
        if (!batonId) {
          throw new BatonRelayError('INVALID_BATON', 'batonId is required');
        }
        const baton = this.deps.relayStore.getBaton(batonId);
        this.assertAccessAllowed('bp.relay.inspect');
        if (!baton) {
          throw new BatonRelayError('BATON_NOT_FOUND', `Baton "${batonId}" not found`);
        }
        return { baton };
      }

      case 'bp.relay.claim': {
        const batonId = asString(params.batonId) ?? asString(params.id) ?? '';
        if (!batonId) {
          throw new BatonRelayError('INVALID_BATON', 'batonId is required');
        }
        const agent = resolveCallerAgent(params, cleanAgent);
        const baton = this.deps.relayStore.claimBaton({
          batonId,
          agent,
          force: params.force === true,
        });
        this.assertAccessAllowed('bp.relay.claim');
        this.deps.onStateChanged?.();
        return { baton };
      }

      case 'bp.relay.complete': {
        const batonId = asString(params.batonId) ?? asString(params.id) ?? '';
        if (!batonId) {
          throw new BatonRelayError('INVALID_BATON', 'batonId is required');
        }
        const agent = resolveCallerAgent(params, cleanAgent);
        const completionSummary =
          asString(params.completionSummary) ?? asString(params.summary) ?? '';
        const completionArtifacts = parseArtifactsInput(
          params.completionArtifacts ?? params.artifacts,
        );
        const baton = this.deps.relayStore.completeBaton({
          batonId,
          agent,
          completionSummary,
          ...(completionArtifacts ? { completionArtifacts } : {}),
        });
        this.assertAccessAllowed('bp.relay.complete');
        this.deps.onStateChanged?.();
        return { baton };
      }

      case 'bp.relay.cancel': {
        const batonId = asString(params.batonId) ?? asString(params.id) ?? '';
        if (!batonId) {
          throw new BatonRelayError('INVALID_BATON', 'batonId is required');
        }
        const agent = resolveCallerAgent(params, cleanAgent);
        const reason = asString(params.reason);
        // Security invariant: Guest agents NEVER get `force: true` to cancel another agent's baton!
        const baton = this.deps.relayStore.cancelBaton({
          batonId,
          agent,
          ...(reason ? { reason } : {}),
          force: false,
        });
        this.assertAccessAllowed('bp.relay.cancel');
        this.deps.onStateChanged?.();
        return { baton };
      }

      default: {
        const _exhaustive: never = method;
        throw Object.assign(new Error(`Unsupported guest call method: ${String(_exhaustive)}`), {
          code: 'METHOD_NOT_ALLOWED',
        });
      }
    }
  }

  private requireExplorationHandlers(method: GuestCallMethod): GuestExplorationHandlers {
    if (!this.deps.explorationHandlers) {
      throw Object.assign(
        new Error(`Exploration/merge handler is not configured on host for "${method}"`),
        { code: 'EXPLORATION_UNAVAILABLE' },
      );
    }
    return this.deps.explorationHandlers;
  }

  private enqueueChoiceAsk(
    guestReqId: string,
    params: Record<string, unknown>,
    cleanAgent: AgentSessionIdentity | undefined,
  ) {
    const question = asString(params.question) ?? asString(params.prompt) ?? asString(params.reason) ?? '';
    const detail = asString(params.detail) ?? asString(params.description) ?? asString(params.context);
    const options = Array.isArray(params.options)
      ? (params.options as ReadonlyArray<string | Partial<BatonAskOption>>)
      : undefined;
    const allowCustomRaw =
      typeof params.allowCustomText === 'boolean'
        ? params.allowCustomText
        : typeof params.allowCustom === 'boolean'
          ? params.allowCustom
          : undefined;
    const previews = Array.isArray(params.previews)
      ? (params.previews as ReadonlyArray<Partial<BatonAskPreviewItem>>)
      : undefined;
    const timeoutMs = parseTimeoutMs(params);
    const originContext = this.getCurrentContextAnchor();

    return this.deps.askManager.enqueueAsk({
      guestReqId,
      kind: 'choice',
      question,
      ...(detail ? { detail } : {}),
      ...(options ? { options } : {}),
      ...(allowCustomRaw !== undefined ? { allowCustomText: allowCustomRaw } : {}),
      ...(previews ? { previews } : {}),
      ...(cleanAgent ? { agent: cleanAgent } : {}),
      originContext,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  }

  private async createRateLimitedMilestone(
    label: string,
    note: string | undefined,
    agent: AgentSessionIdentity | undefined,
  ): Promise<GuestMilestoneResult> {
    const vmState = this.deps.getVmState();
    if (vmState !== 'running') {
      throw Object.assign(new Error(`Isolated macOS VM is not running (state=${vmState})`), {
        code: 'VM_UNAVAILABLE',
      });
    }
    const floor = this.deps.agentController.getFloorSnapshot();
    if (!floor.canAgentAct) {
      throw Object.assign(
        new Error(`Milestone creation blocked while floor is "${floor.state}"`),
        {
          code:
            floor.state === 'Human' || floor.state === 'TakingOver'
              ? 'HUMAN_TAKEOVER_ACTIVE'
              : 'FLOOR_PREEMPTED',
        },
      );
    }
    if (this.deps.isRecoveryRequired()) {
      throw Object.assign(
        new Error('Workspace restore requires human recovery acknowledgment before sealing milestones'),
        { code: 'RECOVERY_REQUIRED' },
      );
    }
    const nowMs = this.now();
    if (this.lastMilestoneAt > 0 && nowMs - this.lastMilestoneAt < this.milestoneMinIntervalMs) {
      const waitMs = this.milestoneMinIntervalMs - (nowMs - this.lastMilestoneAt);
      throw Object.assign(
        new Error(`Milestone rate limit: wait ${Math.ceil(waitMs / 1_000)}s before sealing another milestone`),
        { code: 'RATE_LIMITED' },
      );
    }
    this.lastMilestoneAt = nowMs;
    const node = await this.deps.captureMilestone({ label, note, agent });
    this.deps.onStateChanged?.();
    return {
      nodeId: node.nodeId,
      branchId: node.branchId,
      kind: node.kind,
      label: node.label,
      ...(node.note ? { note: node.note } : {}),
      seq: node.seq,
      timestamp: node.timestamp,
      changedFileCount: node.changedFileCount,
      ...(node.agent ? { agent: { ...node.agent } } : {}),
    };
  }
}
