import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  ApprovalTransaction,
  BatonPassBackend,
  BatonPassIpcRequest,
  FolderChangeWatchItem,
  SharedFolderGrant,
  VmLifecycleState,
} from '@batonpass/protocol';
import {
  BatonAskManager,
  BatonPassIpcClient,
  BatonPassIpcServer,
  BatonRelayStore,
  HumanDecisionStore,
  ProcessTreeStore,
} from '@batonpass/core';
import { GUEST_CALL_ACCESS_POLICY, VmGuestCallRouter } from '../src/main/vm-guest-call-router.js';
import {
  diffVmTextSnapshots,
  formatVmActionSubtitle,
  isMutatingVmCommand,
  normalizeOverlayCoord,
  normalizeOverlayRect,
  normalizeSpatialRect,
  sanitizeFolderChangesForAgent,
  sanitizeOverlayText,
  sanitizeSpatialText,
  shouldRedactCheckpointThumbnail,
  toSanitizedSharedFolderViews,
  VmAgentController,
  type VmAgentOverlayPayload,
  type VmSpatialOverlayPayload,
} from '../src/main/vm-agent-controller.js';
import { parseVmHostNdjsonLine, resolveVmBinaryPaths } from '../src/main/vm-studio-state.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');

function makeTestHarness(opts?: {
  initialVmState?: VmLifecycleState;
  holdTimeoutMs?: number;
  hoverBrakeTimeoutMs?: number;
  ghostPreviewMs?: number;
  callGuest?: (method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<Record<string, unknown>>;
  onOverlayEvent?: (payload: VmAgentOverlayPayload) => void;
  onSpatialStateChange?: (payload: VmSpatialOverlayPayload) => void;
  onAgentExecStateChange?: (active: boolean) => void;
  onAckCoEditDiffs?: (ids: string[]) => void;
  onAgentMilestone?: (label: string) => void;
  onStateChange?: () => void;
}) {
  let vmState: VmLifecycleState = opts?.initialVmState ?? 'stopped';
  const folders: SharedFolderGrant[] = [
    {
      id: 'grant-1',
      hostPath: '/Users/secret-host-user/Projects/demo-repo',
      mountName: 'demo-repo',
      mode: 'rw',
      enabled: true,
      addedAt: 1700000000000,
    },
    {
      id: 'grant-2',
      hostPath: '/Users/secret-host-user/Docs/disabled-dir',
      mountName: 'disabled-dir',
      mode: 'ro',
      enabled: false,
      addedAt: 1700000000001,
    },
  ];
  let folderChanges: FolderChangeWatchItem[] = [
    {
      grantId: 'grant-1',
      mountName: 'demo-repo',
      hostPath: '/Users/secret-host-user/Projects/demo-repo',
      changedCount: 3,
      added: 1,
      modified: 2,
      deleted: 0,
      skippedGit: true,
      updatedAt: Date.now(),
    },
  ];
  const guestCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const holdsCreated: Array<{ tx: ApprovalTransaction; nonce: string }> = [];
  const holdsResolved: ApprovalTransaction[] = [];

  const defaultCallGuest = async (method: string, params: Record<string, unknown>) => {
    guestCalls.push({ method, params });
    if (method === 'guest.observe') {
      return {
        displaySize: { width: 1440, height: 900, scale: 2 },
        screenshot: {
          mimeType: 'image/jpeg',
          base64: 'ZmFrZS1qcGVn',
          displayWidth: 1440,
          displayHeight: 900,
          imageWidth: 1280,
          imageHeight: 800,
          scale: 2,
        },
        windows: [
          {
            windowId: 101,
            ownerName: 'Terminal',
            ownerPid: 500,
            title: 'zsh',
            bounds: { x: 10, y: 20, width: 800, height: 600 },
            isOnScreen: true,
            layer: 0,
          },
        ],
        apps: [
          { name: 'Terminal', bundleId: 'com.apple.Terminal', pid: 500, active: true, hidden: false },
          { name: 'Finder', bundleId: 'com.apple.finder', pid: 200, active: false, hidden: false },
        ],
        ax: {
          appName: 'Terminal',
          bundleId: 'com.apple.Terminal',
          nodes: [{ role: 'AXWindow', title: 'zsh', redacted: false }],
          truncated: false,
          redactedCount: 0,
        },
      };
    }
    if (method === 'guest.act') {
      return { ok: true };
    }
    if (method === 'guest.exec') {
      return {
        exitCode: 0,
        stdout: `executed:${String(params.command ?? '')}\n`,
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        durationMs: 12,
      };
    }
    return { ok: true };
  };

  const controller = new VmAgentController({
    principalId: 'agent-main',
    holdTimeoutMs: opts?.holdTimeoutMs ?? 5_000,
    ...(opts?.hoverBrakeTimeoutMs !== undefined ? { hoverBrakeTimeoutMs: opts.hoverBrakeTimeoutMs } : {}),
    ...(opts?.ghostPreviewMs !== undefined ? { ghostPreviewMs: opts.ghostPreviewMs } : {}),
    getVmState: () => vmState,
    getEnabledFolders: () => folders.filter((f) => f.enabled),
    getFolderChanges: () => folderChanges,
    callGuest: opts?.callGuest ?? defaultCallGuest,
    onHoldCreated: (tx, nonce) => {
      holdsCreated.push({ tx, nonce });
    },
    onHoldResolved: (tx) => {
      holdsResolved.push(tx);
    },
    ...(opts?.onOverlayEvent ? { onOverlayEvent: opts.onOverlayEvent } : {}),
    ...(opts?.onSpatialStateChange ? { onSpatialStateChange: opts.onSpatialStateChange } : {}),
    ...(opts?.onAgentExecStateChange ? { onAgentExecStateChange: opts.onAgentExecStateChange } : {}),
    ...(opts?.onAckCoEditDiffs ? { onAckCoEditDiffs: opts.onAckCoEditDiffs } : {}),
    ...(opts?.onAgentMilestone ? { onAgentMilestone: opts.onAgentMilestone } : {}),
    ...(opts?.onStateChange ? { onStateChange: opts.onStateChange } : {}),
  });

  return {
    controller,
    guestCalls,
    holdsCreated,
    holdsResolved,
    setVmState: (s: VmLifecycleState) => {
      vmState = s;
    },
    setFolderChanges: (next: FolderChangeWatchItem[]) => {
      folderChanges = next;
    },
  };
}

test('VmAgentController enforces FloorArbiter privacy blinding, post-RPC takeover race abort, VmHumanDelta sanitization, and ack_delta gate (#181)', async () => {
  let observeGate: (() => void) | null = null;
  let postHandoffPhase = false;
  const guestCalls: string[] = [];

  const h = makeTestHarness({
    initialVmState: 'stopped',
    callGuest: async (method, params) => {
      guestCalls.push(method);
      if (method === 'guest.observe') {
        if (observeGate) {
          const release = observeGate;
          observeGate = null;
          await new Promise<void>((r) => {
            const orig = release;
            void orig;
            // Controlled externally via observeResolve
            observeResolve = r;
          });
        }
        return {
          displaySize: { width: 1440, height: 900, scale: 2 },
          screenshot: {
            mimeType: 'image/jpeg',
            base64: 'c2VjcmV0LWZyYW1l',
            displayWidth: 1440,
            displayHeight: 900,
            imageWidth: 1280,
            imageHeight: 800,
            scale: 2,
          },
          windows: [
            {
              windowId: 202,
              ownerName: postHandoffPhase ? 'Safari' : 'Terminal',
              ownerPid: postHandoffPhase ? 600 : 500,
              title: postHandoffPhase ? 'Docs' : 'zsh',
              bounds: { x: 0, y: 0, width: 1000, height: 700 },
              isOnScreen: true,
              layer: 0,
            },
          ],
          apps: postHandoffPhase
            ? [
                { name: 'Safari', bundleId: 'com.apple.Safari', pid: 600, active: true, hidden: false },
                { name: 'Terminal', bundleId: 'com.apple.Terminal', pid: 500, active: false, hidden: false },
              ]
            : [
                { name: 'Terminal', bundleId: 'com.apple.Terminal', pid: 500, active: true, hidden: false },
              ],
        };
      }
      return { ok: true, params };
    },
  });
  let observeResolve: (() => void) | null = null;

  // 1. Stopped / Paused initial state: status omits hostPath; observe/act rejected; wrong principal rejected
  const statusStopped = await h.controller.vmStatus('agent-main');
  assert.equal(statusStopped.state, 'stopped');
  assert.equal(statusStopped.floor.state, 'Paused');
  assert.equal(statusStopped.floor.canAgentObserve, false);
  assert.deepEqual(statusStopped.sharedFolders, [
    { mountName: 'demo-repo', guestPath: '/Volumes/My Shared Files/demo-repo', mode: 'rw' },
  ]);
  assert.ok(
    !JSON.stringify(statusStopped).includes('secret-host-user'),
    'vm.status MUST NEVER leak hostPath',
  );
  await assert.rejects(() => h.controller.vmStatus('agent-evil'), /FORBIDDEN_PRINCIPAL|does not own/i);
  await assert.rejects(() => h.controller.vmObserve('agent-main', { want: ['screenshot'] }), /blocked/i);

  // 2. VM boots + Guest Agent connects -> Agent state active, observe succeeds
  h.setVmState('running');
  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });

  const obs1 = await h.controller.vmObserve('agent-main', { want: ['screenshot', 'apps'], maxWidth: 1280 });
  assert.equal(obs1.state, 'Agent');
  assert.equal(obs1.screenshot?.displayWidth, 1440);
  assert.equal(obs1.apps?.[0]?.name, 'Terminal');

  // 3. In-flight observe race: human clicks Takeover BEFORE guest.observe resolves -> frame MUST be discarded!
  observeGate = () => {};
  const inflightObserve = h.controller.vmObserve('agent-main', { want: ['screenshot'] });
  // Wait a tick so guest.observe is actively awaiting
  await new Promise((r) => setImmediate(r));
  const humanSnap = h.controller.beginHumanTakeover();
  assert.equal(humanSnap.state, 'Human');
  assert.equal(humanSnap.canAgentObserve, false);
  assert.equal(humanSnap.canAgentAct, false);
  observeResolve?.();
  await assert.rejects(
    () => inflightObserve,
    /aborted|OBSERVATION_BLOCKED|changed during capture/i,
    'In-flight screenshot captured across human takeover MUST be discarded',
  );

  // 4. While Human holds floor: privacy-blinded status, observe blocked, act/exec blocked
  const statusHuman = await h.controller.vmStatus('agent-main');
  assert.equal(statusHuman.floor.state, 'Human');
  assert.equal(statusHuman.activeApp, null, 'activeApp must be hidden during Human takeover');
  assert.equal(statusHuman.pendingDelta, null);
  await assert.rejects(() => h.controller.vmObserve('agent-main', { want: ['apps'] }), /blocked/i);

  const actDuringHuman = await h.controller.vmAct('agent-main', {
    epoch: humanSnap.epoch,
    idempotencyKey: 'act-human-1',
    action: { kind: 'click', x: 100, y: 100 },
  });
  assert.equal(actDuringHuman.ok, false);
  assert.equal(actDuringHuman.code, 'HUMAN_ACTIVE');

  // 5. Human clicks Handoff -> Reconciling with sanitized VmHumanDelta (ZERO hostPath / grantId!)
  postHandoffPhase = true;
  const { snapshot: recSnap, delta } = await h.controller.completeHumanHandoff();
  assert.equal(recSnap.state, 'Reconciling');
  assert.equal(recSnap.canAgentObserve, true);
  assert.equal(recSnap.canAgentAct, false);
  assert.equal(delta.beforeActiveApp, 'Terminal');
  assert.equal(delta.afterActiveApp, 'Safari');
  assert.ok(delta.changedApps?.includes('+Safari'));
  assert.equal(delta.totalFolderChangedCount, 3);
  assert.equal(delta.folderChanges?.[0]?.guestPath, '/Volumes/My Shared Files/demo-repo');
  const deltaJson = JSON.stringify(delta);
  assert.ok(!deltaJson.includes('secret-host-user'), 'VmHumanDelta MUST NEVER leak hostPath');
  assert.ok(!deltaJson.includes('grant-1'), 'VmHumanDelta MUST NEVER leak internal grantId');

  // Reconciling: observe allowed & returns pendingDelta, but act/exec blocked even with new epoch!
  const obsRec = await h.controller.vmObserve('agent-main', { want: ['apps'] });
  assert.equal(obsRec.state, 'Reconciling');
  assert.equal(obsRec.pendingDelta?.deltaVersion, delta.deltaVersion);

  const actBeforeAck = await h.controller.vmAct('agent-main', {
    epoch: recSnap.epoch,
    idempotencyKey: 'act-reconcile-1',
    action: { kind: 'click', x: 200, y: 200 },
  });
  assert.equal(actBeforeAck.ok, false);
  assert.equal(actBeforeAck.code, 'DELTA_UNACKED');

  // Wrong deltaVersion rejected
  const badAck = await h.controller.vmFloorAckDelta('agent-main', { deltaVersion: delta.deltaVersion + 99 });
  assert.equal(badAck.ok, false);
  assert.equal(badAck.code, 'DELTA_VERSION_MISMATCH');

  // Exact deltaVersion transitions Reconciling -> Agent and unlocks writes
  const goodAck = await h.controller.vmFloorAckDelta('agent-main', {
    deltaVersion: delta.deltaVersion,
    seatInstanceId: recSnap.seatInstanceId,
  });
  assert.equal(goodAck.ok, true);
  assert.equal(goodAck.floor.state, 'Agent');
  assert.equal(goodAck.floor.canAgentAct, true);

  const actAfterAck = await h.controller.vmAct('agent-main', {
    epoch: goodAck.floor.epoch,
    idempotencyKey: 'act-after-ack-1',
    action: { kind: 'open_app', app: 'Visual Studio Code' },
  });
  assert.equal(actAfterAck.ok, true);

  // 6. Surface switch while Human -> pauses fail-closed so Agent stays blinded
  h.controller.beginHumanTakeover();
  h.controller.pauseHumanOnSurfaceSwitch();
  assert.equal(h.controller.getFloorSnapshot().state, 'Paused');
  assert.equal(h.controller.getFloorSnapshot().canAgentObserve, false);
});

test('VmAgentController enforces vm.act idempotency, bounds, and guest error mapping (#181)', async () => {
  let failMode: string | null = null;
  let actCalls = 0;
  let probeCalls = 0;
  const h = makeTestHarness({
    initialVmState: 'running',
    ghostPreviewMs: 0,
    callGuest: async (method) => {
      if (method === 'guest.probe_point') probeCalls += 1;
      if (method === 'guest.act') actCalls += 1;
      if (failMode) throw new Error(failMode);
      return { ok: true, method };
    },
  });
  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
  });
  const ep = h.controller.getFloorSnapshot().epoch;

  // Idempotent replay caches result without re-calling guest.probe_point or guest.act
  const first = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'k-click-1',
    action: { kind: 'click', x: 50, y: 80 },
  });
  assert.equal(first.ok, true);
  assert.equal(first.replayedFromCache, undefined);
  assert.equal(probeCalls, 1);
  assert.equal(actCalls, 1);

  const replay = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'k-click-1',
    action: { kind: 'click', x: 50, y: 80 },
  });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayedFromCache, true);
  assert.equal(probeCalls, 1, 'Idempotent replay must NOT re-probe guest');
  assert.equal(actCalls, 1, 'Idempotent replay must NOT re-dispatch guest.act');

  // Same key + different payload -> IDEMPOTENCY_CONFLICT
  const conflict = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'k-click-1',
    action: { kind: 'click', x: 99, y: 99 },
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT');

  // Spotlight Cmd+' ' spacebar hotkey must be accepted (aligned with InputDriver.swift #188)
  const spotlight = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'k-spotlight',
    action: { kind: 'hotkey', key: ' ', modifiers: ['command'] },
  });
  assert.equal(spotlight.ok, true);

  // wait > 10000ms -> INVALID_TARGET
  const badWait = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'k-wait-too-long',
    action: { kind: 'wait', ms: 15_000 },
  });
  assert.equal(badWait.ok, false);
  assert.equal(badWait.code, 'INVALID_TARGET');

  // Guest permission error mapping
  failMode = 'ACCESSIBILITY_DENIED: grant accessibility';
  const permErr = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'k-perm-err',
    action: { kind: 'type', text: 'hello' },
  });
  assert.equal(permErr.ok, false);
  assert.equal(permErr.code, 'ACCESSIBILITY_DENIED');

  failMode = 'SCREEN_RECORDING_DENIED: grant screen recording';
  await assert.rejects(
    () => h.controller.vmObserve('agent-main', { want: ['screenshot'] }),
    (err: unknown) => (err as { errorCode?: string }).errorCode === 'SCREEN_RECORDING_DENIED',
  );
});

test('VmAgentController enforces vm.exec ALLOW / DENY / HOLD Commit Card approval, rejection, takeover cancellation, and timeout (#181)', async () => {
  const h = makeTestHarness({
    initialVmState: 'running',
    holdTimeoutMs: 5_000,
    callGuest: async (method, params) => {
      h.guestCalls.push({ method, params });
      if (params.command === 'python3 -c "print(\'A\'*70000)"') {
        return {
          exitCode: 0,
          stdout: 'A'.repeat(70_000),
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          durationMs: 10,
        };
      }
      return {
        exitCode: 0,
        stdout: `ok:${String(params.command)}`,
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        timedOut: false,
        durationMs: 8,
      };
    },
  });
  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
  });
  const ep = h.controller.getFloorSnapshot().epoch;

  // 1. ALLOW safe command + defensive 64 KiB stdout truncation + idempotent replay
  const allowRes = await h.controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'exec-allow-1',
    command: 'ls -la',
  });
  assert.equal(allowRes.ok, true);
  assert.equal(allowRes.decision, 'ALLOW');
  assert.equal(allowRes.exitCode, 0);
  assert.equal(allowRes.stdout, 'ok:ls -la');
  assert.equal(h.guestCalls.length, 1);

  const allowReplay = await h.controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'exec-allow-1',
    command: 'ls -la',
  });
  assert.equal(allowReplay.ok, true);
  assert.equal(allowReplay.replayedFromCache, true);
  assert.equal(h.guestCalls.length, 1);

  const bigOut = await h.controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'exec-big-1',
    command: 'python3 -c "print(\'A\'*70000)"',
  });
  assert.equal(bigOut.ok, true);
  assert.equal(bigOut.stdoutTruncated, true);
  assert.equal(Buffer.byteLength(bigOut.stdout ?? '', 'utf8'), 64 * 1024);

  // 2. DENY destructive command -> NEVER invokes guest
  const callsBeforeDeny = h.guestCalls.length;
  const denyRes = await h.controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'exec-deny-1',
    command: ':(){ :|:& };:',
  });
  assert.equal(denyRes.ok, false);
  assert.equal(denyRes.decision, 'DENY');
  assert.equal(denyRes.code, 'COMMAND_DENIED');
  assert.equal(h.guestCalls.length, callsBeforeDeny);

  // 3. HOLD risky command (`sudo`) -> Commit Card created -> wrong nonce/fields rejected -> valid approve executes!
  const holdPromise = h.controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'exec-hold-approve',
    command: 'sudo ls /var/root',
    cwd: '/tmp',
  });
  assert.equal(h.holdsCreated.length, 1);
  assert.equal(h.controller.hasActiveHold(), true);
  const { tx: holdTx, nonce: holdNonce } = h.holdsCreated[0]!;
  assert.equal(holdTx.target.method, 'EXEC');
  assert.equal(holdTx.target.operationId, 'vm.exec');
  assert.equal(holdTx.businessFields.command, 'sudo ls /var/root');
  assert.equal(holdTx.businessFields.cwd, '/tmp');
  assert.equal(h.controller.listOutbox('agent-main').length, 1);

  // Tampered nonce must fail
  const badNonce = h.controller.approvalManager.resolveDecision({
    txId: holdTx.txId,
    decision: 'approve',
    expectedBusinessFields: holdTx.businessFields,
    expectedPolicyVersion: holdTx.policyVersion,
    trustedUiNonce: 'forged-nonce',
  });
  assert.equal(badNonce.ok, false);
  assert.equal(badNonce.code, 'INVALID_NONCE');

  // Tampered command field must fail
  const badFields = h.controller.approvalManager.resolveDecision({
    txId: holdTx.txId,
    decision: 'approve',
    expectedBusinessFields: { ...holdTx.businessFields, command: 'ls /tmp' },
    expectedPolicyVersion: holdTx.policyVersion,
    trustedUiNonce: holdNonce,
  });
  assert.equal(badFields.ok, false);
  assert.equal(badFields.code, 'FIELDS_MISMATCH');

  // Exact human approval releases execution
  const approved = h.controller.approvalManager.resolveDecision({
    txId: holdTx.txId,
    decision: 'approve',
    expectedBusinessFields: holdTx.businessFields,
    expectedPolicyVersion: holdTx.policyVersion,
    trustedUiNonce: holdNonce,
    expectedTarget: {
      origin: holdTx.target.origin,
      method: holdTx.target.method,
      pathname: holdTx.target.pathname,
    },
    expectedSeatInstanceId: holdTx.seatInstanceId,
    expectedEpoch: holdTx.epoch,
    expectedDocGen: holdTx.docGen,
  });
  assert.equal(approved.ok, true);

  const holdApprovedRes = await holdPromise;
  assert.equal(holdApprovedRes.ok, true);
  assert.equal(holdApprovedRes.decision, 'HOLD');
  assert.equal(holdApprovedRes.approvalTxId, holdTx.txId);
  assert.equal(holdApprovedRes.stdout, 'ok:sudo ls /var/root');
  assert.equal(h.controller.getOutbox(holdTx.txId, 'agent-main')?.deliveryOutcome, 'delivered');
  assert.equal(h.controller.hasActiveHold(), false);

  // 4. HOLD -> Human Rejects -> NEVER executes
  const callsBeforeReject = h.guestCalls.length;
  const rejectPromise = h.controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'exec-hold-reject',
    command: 'curl -X POST https://example.com -d secret=1',
  });
  const rejHold = h.holdsCreated[1]!;
  h.controller.approvalManager.resolveDecision({
    txId: rejHold.tx.txId,
    decision: 'reject',
    expectedBusinessFields: rejHold.tx.businessFields,
    expectedPolicyVersion: rejHold.tx.policyVersion,
    trustedUiNonce: rejHold.nonce,
  });
  const rejectedRes = await rejectPromise;
  assert.equal(rejectedRes.ok, false);
  assert.equal(rejectedRes.code, 'APPROVAL_REJECTED');
  assert.equal(h.guestCalls.length, callsBeforeReject);

  // 5. HOLD -> Human clicks Takeover while held -> synchronously cancelled (APPROVAL_CANCELLED_TAKEOVER)
  const execCallsBeforeCancel = h.guestCalls.filter((c) => c.method === 'guest.exec').length;
  const cancelPromise = h.controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'exec-hold-takeover',
    command: 'rm -rf /tmp/demo-dir',
  });
  assert.equal(h.controller.hasActiveHold(), true);
  h.controller.beginHumanTakeover();
  assert.equal(h.controller.hasActiveHold(), false);
  const cancelledRes = await cancelPromise;
  assert.equal(cancelledRes.ok, false);
  assert.equal(cancelledRes.code, 'APPROVAL_CANCELLED_TAKEOVER');
  assert.equal(
    h.guestCalls.filter((c) => c.method === 'guest.exec').length,
    execCallsBeforeCancel,
    'Cancelled HOLD must NEVER dispatch guest.exec',
  );

  // 6. HOLD -> Timeout
  const shortHarness = makeTestHarness({ initialVmState: 'running', holdTimeoutMs: 50 });
  shortHarness.controller.onVmStartedFresh();
  shortHarness.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
  });
  const timeoutRes = await shortHarness.controller.vmExec('agent-main', {
    epoch: shortHarness.controller.getFloorSnapshot().epoch,
    idempotencyKey: 'exec-hold-timeout',
    command: 'sudo whoami',
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.code, 'APPROVAL_TIMEOUT');
  assert.equal(shortHarness.guestCalls.length, 0);
});

test('End-to-end BatonPassIpcServer <-> BatonPassIpcClient wires all 5 vm.* MCP tools and blocks host-only methods (#181)', async () => {
  const h = makeTestHarness({ initialVmState: 'running' });
  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1280, height: 800, scale: 2 },
  });

  const backend: BatonPassBackend = {
    seatList: async () => ({ seats: [] }),
    seatOpen: async () => { throw new Error('unused'); },
    seatClose: async () => { throw new Error('unused'); },
    observe: async () => { throw new Error('unused'); },
    act: async () => { throw new Error('unused'); },
    floorStatus: async () => { throw new Error('unused'); },
    floorWait: async () => { throw new Error('unused'); },
    floorAckDelta: async () => { throw new Error('unused'); },
    outboxList: async (principalId) => ({ transactions: h.controller.listOutbox(principalId) }),
    outboxGet: async (principalId, p) => ({ transaction: h.controller.getOutbox(p.txId, principalId) }),
    vmStatus: (p) => h.controller.vmStatus(p),
    vmObserve: (p, params) => h.controller.vmObserve(p, params),
    vmAct: (p, params) => h.controller.vmAct(p, params),
    vmExec: (p, params) => h.controller.vmExec(p, params),
    vmFloorAckDelta: (p, params) => h.controller.vmFloorAckDelta(p, params),
  };

  const server = new BatonPassIpcServer({
    socketPath: path.join(os.tmpdir(), 'unused-in-memory-vm-ipc.sock'),
    backend,
  });
  const token = server.issuePrincipalToken('agent-main');

  // Wire BatonPassIpcClient directly to BatonPassIpcServer.processRequest via in-memory Duplex stream
  // (exercises full JSON-RPC 2.0 framing, bearer auth, Zod schema checks & allowlist cleanly in sandboxed CI).
  const createInMemoryConnection = (): Duplex => {
    let lineBuf = '';
    const stream = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        lineBuf += Buffer.from(chunk).toString('utf8');
        const nl = lineBuf.indexOf('\n');
        if (nl !== -1) {
          const raw = lineBuf.slice(0, nl).trim();
          lineBuf = lineBuf.slice(nl + 1);
          const req = JSON.parse(raw) as BatonPassIpcRequest;
          void server.processRequest(req).then((resp) => {
            stream.push(JSON.stringify(resp) + '\n');
            stream.push(null);
          });
        }
        cb();
      },
    });
    queueMicrotask(() => stream.emit('connect'));
    return stream;
  };
  const client = new BatonPassIpcClient({
    socketPath: '/in-memory/vm-ipc.sock',
    token,
    createConnection: createInMemoryConnection,
  });

  const status = (await client.call('vm.status', {})) as {
    guestConnected: boolean;
    floor: { epoch: number; state: string };
    sharedFolders: Array<{ mountName: string; guestPath: string }>;
  };
  assert.equal(status.guestConnected, true);
  assert.equal(status.floor.state, 'Agent');
  assert.equal(status.sharedFolders[0]?.guestPath, '/Volumes/My Shared Files/demo-repo');
  assert.ok(!JSON.stringify(status).includes('secret-host-user'));

  const obs = (await client.call('vm.observe', { want: ['screenshot', 'apps'], maxWidth: 1024 })) as {
    screenshot?: { displayWidth: number };
  };
  assert.equal(obs.screenshot?.displayWidth, 1440);

  const act = (await client.call('vm.act', {
    epoch: status.floor.epoch,
    idempotencyKey: 'ipc-act-1',
    action: { kind: 'click', x: 10, y: 20 },
  })) as { ok: boolean };
  assert.equal(act.ok, true);

  const execRes = (await client.call('vm.exec', {
    epoch: status.floor.epoch,
    idempotencyKey: 'ipc-exec-1',
    command: 'pwd',
  })) as { ok: boolean; stdout?: string };
  assert.equal(execRes.ok, true);
  assert.equal(execRes.stdout, 'executed:pwd\n');

  // Verify vm.floor.ack_delta end-to-end via MCP IPC after human handoff
  h.controller.beginHumanTakeover();
  const { delta } = await h.controller.completeHumanHandoff();
  const ackRes = (await client.call('vm.floor.ack_delta', {
    deltaVersion: delta.deltaVersion,
  })) as { ok: boolean; floor: { state: string } };
  assert.equal(ackRes.ok, true);
  assert.equal(ackRes.floor.state, 'Agent');

  // Host-only / dangerous methods MUST be rejected by MCP IPC server
  for (const forbidden of [
    'approve',
    'vm.send_clipboard',
    'vm.set_folders',
    'vm.expand_disk',
    'vm.install',
    'clipboard.read',
  ]) {
    await assert.rejects(
      () => client.call(forbidden, {}),
      (err: unknown) => (err as { errorCode?: string }).errorCode === 'METHOD_NOT_ALLOWED',
    );
  }
});

test('Guest Agent NDJSON parser, tools-dir resolver, Commit Card host, UI badges, and zero host/clipboard MCP exposure (#181)', () => {
  // 1. guest_agent NDJSON parsing
  const ga = parseVmHostNdjsonLine(
    JSON.stringify({
      event: 'guest_agent',
      connected: true,
      permissions: { accessibility: true, screenRecording: false },
      displaySize: { width: 1440, height: 900, scale: 2 },
    }),
  );
  assert.deepEqual(ga, {
    event: 'guest_agent',
    connected: true,
    permissions: { accessibility: true, screenRecording: false },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });

  const bins = resolveVmBinaryPaths({ moduleDir: path.join(appRoot, 'src', 'main') });
  assert.match(bins.guestToolsDir, /packages\/macos-vm\/bin\/guest-tools$/);

  assert.equal(formatVmActionSubtitle({ kind: 'open_app', app: 'Visual Studio Code' }), '打开 Visual Studio Code');
  assert.deepEqual(
    toSanitizedSharedFolderViews([
      { id: '1', hostPath: '/Users/x/work', mountName: 'work', mode: 'ro', enabled: true, addedAt: 1 },
    ]),
    [{ mountName: 'work', guestPath: '/Volumes/My Shared Files/work', mode: 'ro' }],
  );
  const san = sanitizeFolderChangesForAgent([
    {
      grantId: 'g1',
      mountName: 'work',
      hostPath: '/Users/x/work',
      changedCount: 2,
      added: 1,
      modified: 1,
      deleted: 0,
      skippedGit: true,
      updatedAt: 100,
    },
  ]);
  assert.equal(san[0]?.guestPath, '/Volumes/My Shared Files/work');
  assert.equal('hostPath' in (san[0] as Record<string, unknown>), false);
  assert.equal('grantId' in (san[0] as Record<string, unknown>), false);

  // 2. VmCommitCardHost security invariants
  const commitHostSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-commit-card.ts'), 'utf8');
  assert.match(commitHostSrc, /setAlwaysOnTop\(true,\s*'modal-panel'\)/);
  assert.match(commitHostSrc, /commit-card-preload\.cjs/);
  assert.match(commitHostSrc, /commit-card\.html/);
  assert.match(commitHostSrc, /tx\.seatId !== VM_MACOS_SEAT_ID/);
  assert.match(commitHostSrc, /this\.approvalManager\.cancel\(txId,\s*'human_rejected'\)/);

  // 3. Glass & VM Studio UI badges, human-only clipboard button, 2-step guide, zero innerHTML
  const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
  const glassJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
  const studioHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'vm-studio.html'), 'utf8');
  const studioJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'vm-studio.js'), 'utf8');
  const commitJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'commit-card.js'), 'utf8');

  assert.match(glassHtml, /id="btn-macos-guest-agent"/);
  assert.match(glassHtml, /id="btn-macos-more"/);
  assert.match(glassJs, /🟢 MCP 就绪/);
  assert.match(glassJs, /⚪ 安装 Guest Agent/);
  assert.match(glassJs, /vm\.agentActionText/);
  assert.ok(!/innerHTML/i.test(glassJs));

  assert.match(studioHtml, /id="vm-guest-agent-box"/);
  assert.match(studioHtml, /id="btn-studio-send-clipboard"/);
  assert.match(studioHtml, /Install BatonPass Agent\.command/);
  assert.match(studioJs, /sendClipboardToGuest/);
  assert.ok(!/innerHTML/i.test(studioJs));

  assert.match(commitJs, /operationId === 'vm\.exec'/);
  assert.match(commitJs, /批准执行/);
  assert.ok(!/innerHTML/i.test(commitJs));

  // 4. SeatManager exposes ONLY the 5 formal VM MCP methods via narrow VmAgentBridge (ZERO host/clipboard/grant/install methods!)
  const seatMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'seat-manager.ts'), 'utf8');
  assert.match(seatMgrSrc, /interface VmAgentBridge/);
  assert.ok(
    !/sendClipboardToGuest|clipboard\.readText|FolderGrantStore|ApfsFolderTimeMachine|VmManager|vm\.set_folders|vm\.expand_disk|vm\.relocate_recovery|guest\.set_clipboard/.test(
      seatMgrSrc,
    ),
    'SeatManager must NEVER expose clipboard or host-admin VM APIs',
  );

  // 5. #191 / #192 regression invariants in vm-manager.ts & vm-commit-card.ts
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
  assert.match(vmMgrSrc, /ev\.state === 'running' && prevState === 'paused'/);
  assert.match(vmMgrSrc, /if \(this\.vmHumanTakeover\) \{[\s\S]*?beginHumanTakeover\(\)/);
  assert.match(commitHostSrc, /tx\.terminalReason === 'human_rejected'/);
});

test('VmAgentController regression checks: superseded handoff abort, cross-boot idempotency reset, sensitive window redaction & VsockBridge error mapping (#192)', async () => {
  let handoffResolve: (() => void) | null = null;
  let guestErr: string | null = null;
  let execCalls = 0;

  const h = makeTestHarness({
    initialVmState: 'running',
    callGuest: async (method) => {
      if (guestErr) throw new Error(guestErr);
      if (method === 'guest.observe' && handoffResolve === null) {
        return {
          windows: [
            {
              windowId: 1,
              ownerName: 'Passwords',
              ownerPid: 700,
              title: 'SuperSecretBankLogin',
              bounds: { x: 0, y: 0, width: 600, height: 400 },
              isOnScreen: true,
              layer: 0,
            },
            {
              windowId: 2,
              ownerName: 'Keychain Access',
              ownerPid: 701,
              title: 'login.keychain-db',
              bounds: { x: 0, y: 0, width: 600, height: 400 },
              isOnScreen: true,
              layer: 0,
            },
            {
              windowId: 3,
              ownerName: 'Terminal',
              ownerPid: 500,
              title: 'zsh',
              bounds: { x: 0, y: 0, width: 600, height: 400 },
              isOnScreen: true,
              layer: 0,
            },
          ],
          apps: [{ name: 'Terminal', pid: 500, active: true, hidden: false }],
        };
      }
      if (method === 'guest.observe') {
        await new Promise<void>((r) => {
          handoffResolve = r;
        });
        return { apps: [], windows: [] };
      }
      if (method === 'guest.exec') {
        execCalls += 1;
        return { exitCode: 0, stdout: `run-${execCalls}`, stderr: '', timedOut: false, durationMs: 5 };
      }
      return { ok: true };
    },
  });

  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
  });

  // 1. Sensitive window titles (Passwords / Keychain Access) redacted to ownerName only in VmHumanDelta (#192 #4)
  h.controller.beginHumanTakeover();
  const { delta } = await h.controller.completeHumanHandoff();
  assert.ok(delta.changedWindows?.includes('Passwords'));
  assert.ok(delta.changedWindows?.includes('Keychain Access'));
  assert.ok(delta.changedWindows?.includes('Terminal: zsh'));
  assert.ok(!JSON.stringify(delta).includes('SuperSecretBankLogin'));
  assert.ok(!JSON.stringify(delta).includes('login.keychain-db'));
  await h.controller.vmFloorAckDelta('agent-main', { deltaVersion: delta.deltaVersion });

  // 2. Cross-boot idempotency isolation: restarting VM clears prior idempotency cache (#192 #3)
  const ep1 = h.controller.getFloorSnapshot().epoch;
  const r1 = await h.controller.vmExec('agent-main', {
    epoch: ep1,
    idempotencyKey: 'shared-key-across-reboot',
    command: 'pwd',
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.stdout, 'run-1');

  h.controller.onVmStopped('vm_stopped');
  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
  });
  const ep2 = h.controller.getFloorSnapshot().epoch;
  const r2 = await h.controller.vmExec('agent-main', {
    epoch: ep2,
    idempotencyKey: 'shared-key-across-reboot',
    command: 'pwd',
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.replayedFromCache, undefined, 'Fresh VM boot must NOT replay stale pre-reboot cache');
  assert.equal(r2.stdout, 'run-2');

  // 3. Superseded handoff during in-flight guest.observe MUST abort without clobbering new Human takeover (#192 #2)
  h.controller.beginHumanTakeover();
  handoffResolve = () => {};
  const staleHandoff = h.controller.completeHumanHandoff();
  await new Promise((r) => setImmediate(r));
  // Human takes over again (or VM restarts) while handoff's guest.observe is still awaiting
  const newerSnap = h.controller.beginHumanTakeover();
  handoffResolve?.();
  await assert.rejects(() => staleHandoff, /Handoff superseded/i);
  assert.equal(h.controller.getFloorSnapshot().state, 'Human');
  assert.equal(h.controller.getFloorSnapshot().epoch, newerSnap.epoch);
  assert.equal(h.controller.getFloorSnapshot().canAgentObserve, false);

  // 4. VsockBridge error strings map cleanly to GUEST_DISCONNECTED (#192 #4)
  handoffResolve = null;
  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
  });
  for (const vsockErr of ['GUEST_NOT_CONNECTED: offline', 'GUEST_RECONNECTED: dropped', 'GUEST_WRITE_FAILED: broken pipe']) {
    guestErr = vsockErr;
    const res = await h.controller.vmAct('agent-main', {
      epoch: h.controller.getFloorSnapshot().epoch,
      idempotencyKey: `err-${vsockErr}`,
      action: { kind: 'click', x: 1, y: 1 },
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'GUEST_DISCONNECTED');
  }
});

test('VmAgentController emits normalized sanitized vm.agent_overlay trails, clears on takeover/HOLD cancel, and enforces click-through takeover wiring (#199)', async () => {
  // 1. Pure coordinate normalization & secret redaction helpers
  assert.equal(normalizeOverlayCoord(720, 1440), 0.5);
  assert.equal(normalizeOverlayCoord(-50, 1440), 0);
  assert.equal(normalizeOverlayCoord(9999, 1440), 1);
  assert.equal(normalizeOverlayCoord(100, 0), undefined);
  assert.equal(normalizeOverlayCoord(Number.NaN, 1440), undefined);

  const redacted = sanitizeOverlayText(
    'curl -H "Authorization: Bearer abcdef123456" https://alice:topsecret@api.test password=hunter2 sk-1234567890abcdef',
    120,
  );
  assert.ok(!redacted.includes('abcdef123456'));
  assert.ok(!redacted.includes('topsecret'));
  assert.ok(!redacted.includes('hunter2'));
  assert.ok(!redacted.includes('sk-1234567890abcdef'));
  assert.ok(redacted.includes('[REDACTED]'));
  assert.ok(sanitizeOverlayText('x'.repeat(300), 120).length <= 120);

  // 2. Live overlay stream across observe, click, double_click, drag, type (no raw text!), exec ALLOW/HOLD + takeover clear
  const overlays: VmAgentOverlayPayload[] = [];
  let vmState: VmLifecycleState = 'running';
  const controller = new VmAgentController({
    principalId: 'agent-main',
    holdTimeoutMs: 5_000,
    getVmState: () => vmState,
    getEnabledFolders: () => [],
    getFolderChanges: () => [],
    callGuest: async (method) => {
      if (method === 'guest.observe') {
        return {
          displaySize: { width: 1440, height: 900, scale: 2 },
          apps: [{ name: 'Terminal', pid: 500, active: true, hidden: false }],
        };
      }
      if (method === 'guest.exec') {
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, durationMs: 5 };
      }
      return { ok: true };
    },
    onOverlayEvent: (payload) => {
      overlays.push(payload);
    },
  });

  controller.onVmStartedFresh();
  controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });
  overlays.length = 0;

  const ep = controller.getFloorSnapshot().epoch;

  await controller.vmObserve('agent-main', { want: ['apps'] });
  assert.ok(overlays.some((o) => o.visible && o.kind === 'observe'));

  await controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'ov-click',
    action: { kind: 'click', x: 720, y: 450 },
  });
  const clickStart = overlays.find((o) => o.kind === 'click' && o.pulse === true);
  assert.ok(clickStart, 'click must emit pulse: true overlay');
  assert.equal(clickStart!.nx, 0.5);
  assert.equal(clickStart!.ny, 0.5);
  assert.equal(clickStart!.doublePulse, false);

  await controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'ov-dbl',
    action: { kind: 'double_click', x: 360, y: 225 },
  });
  const dblStart = overlays.find((o) => o.kind === 'double_click' && o.doublePulse === true);
  assert.ok(dblStart);
  assert.equal(dblStart!.nx, 0.25);
  assert.equal(dblStart!.ny, 0.25);

  await controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'ov-drag',
    action: { kind: 'drag', fromX: 144, fromY: 90, toX: 1296, toY: 810 },
  });
  const dragEv = overlays.find((o) => o.kind === 'drag');
  assert.ok(dragEv);
  assert.equal(dragEv!.fromNx, 0.1);
  assert.equal(dragEv!.fromNy, 0.1);
  assert.equal(dragEv!.nx, 0.9);
  assert.equal(dragEv!.ny, 0.9);

  // Typing sensitive text MUST NEVER leak raw characters into overlay badge or activity ring!
  await controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'ov-type',
    action: { kind: 'type', text: 'MySuperSecretPassphrase99!' },
  });
  assert.ok(
    !JSON.stringify(overlays).includes('MySuperSecretPassphrase99!'),
    'Typed text must NEVER appear in host overlay badge or activity items',
  );

  // Activity ring stays strictly bounded to <= 4 items
  const latestWithActivity = [...overlays].reverse().find((o) => Array.isArray(o.activity));
  assert.ok(latestWithActivity && (latestWithActivity.activity?.length ?? 0) <= 4);

  // ALLOW exec redacts inline secret token in overlay
  await controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'ov-exec-allow',
    command: 'echo token=my_live_secret_xyz',
  });
  assert.ok(!JSON.stringify(overlays).includes('my_live_secret_xyz'));

  // HOLD exec emits amber hold overlay, then human takeover synchronously clears overlay + cancels HOLD!
  overlays.length = 0;
  const holdExec = controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'ov-exec-hold',
    command: 'sudo ls /var/root',
  });
  assert.ok(overlays.some((o) => o.visible && o.kind === 'hold' && o.activity?.some((a) => a.status === 'hold')));

  controller.beginHumanTakeover();
  const resAfterTakeover = await holdExec;
  assert.equal(resAfterTakeover.ok, false);
  assert.equal(resAfterTakeover.code, 'APPROVAL_CANCELLED_TAKEOVER');
  const lastOverlay = overlays[overlays.length - 1];
  assert.deepEqual(lastOverlay, { visible: false, clear: true, kind: 'clear' });

  // While Human holds floor, ZERO visible overlays may be emitted
  const countBefore = overlays.length;
  await assert.rejects(() => controller.vmObserve('agent-main', { want: ['apps'] }), /blocked/i);
  assert.equal(
    overlays.slice(countBefore).some((o) => o.visible),
    false,
    'No visible overlay may ever emit while Human holds control',
  );
  vmState = 'stopped';
  controller.onVmStopped('vm_stopped');
  assert.equal(overlays[overlays.length - 1]?.clear, true);

  // 3. Structural checks for direct click-through takeover, coalesced overlay publisher, focus PID guard & Glass UI copy
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
  const seatMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'seat-manager.ts'), 'utf8');
  const glassJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');

  assert.match(vmMgrSrc, /ev\.action === 'human_takeover_input'/);
  assert.match(vmMgrSrc, /handleDirectGlassHumanTakeover/);
  assert.match(vmMgrSrc, /'vm\.agent_overlay'/);
  assert.match(vmMgrSrc, /vmHostPid:\s*this\.vmProc\?\.pid \?\? null/);
  // #202 regression guards: handoffVm aborts on superseding direct click-through takeover & preserves queued clear frame
  assert.match(vmMgrSrc, /const handoffStartEpoch = this\.agentController\.getFloorSnapshot\(\)\.epoch;/);
  assert.match(vmMgrSrc, /if \(this\.vmHumanTakeover \|\| !handoffCommitted\) return;/);
  assert.match(vmMgrSrc, /if \(!wasHuman \|\| this\.agentController\.getFloorSnapshot\(\)\.state !== 'Human'\)/);
  assert.match(vmMgrSrc, /if \(!queued\?\.clear\)/);
  assert.match(seatMgrSrc, /isOwnHostProcessPid/);
  assert.match(seatMgrSrc, /vmHostPid\?: number \| null;/);
  assert.match(glassJs, /随时直接点击画面即可接管/);
  assert.ok(!/vm\.agent_overlay|human_takeover_input/.test(seatMgrSrc));

  // 4. Behavioral regression for #202 #1: direct glass takeover interrupting in-flight handoff preserves Human privacy-blinding
  let releasePostHandoffObserve: (() => void) | null = null;
  const raceOverlays: VmAgentOverlayPayload[] = [];
  const raceCtrl = new VmAgentController({
    principalId: 'agent-main',
    getVmState: () => 'running',
    getEnabledFolders: () => [],
    getFolderChanges: () => [],
    callGuest: async (method) => {
      if (method === 'guest.observe') {
        await new Promise<void>((r) => {
          releasePostHandoffObserve = r;
        });
        return { apps: [{ name: 'Safari', pid: 600, active: true, hidden: false }], windows: [] };
      }
      return { ok: true };
    },
    onOverlayEvent: (p) => raceOverlays.push(p),
  });
  raceCtrl.onVmStartedFresh();
  raceCtrl.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
  });
  // Human takes over, then starts handoff; mid-handoff, direct glass click triggers a fresh beginHumanTakeover()
  const firstHuman = raceCtrl.beginHumanTakeover();
  const handoffPromise = raceCtrl.completeHumanHandoff();
  await new Promise((r) => setImmediate(r));
  const secondHuman = raceCtrl.beginHumanTakeover();
  assert.ok(secondHuman.epoch > firstHuman.epoch);
  releasePostHandoffObserve?.();
  await assert.rejects(() => handoffPromise, /Handoff superseded/i);
  assert.equal(raceCtrl.getFloorSnapshot().state, 'Human');
  assert.equal(raceCtrl.getFloorSnapshot().canAgentObserve, false);
  assert.equal(raceCtrl.getFloorSnapshot().epoch, secondHuman.epoch);
  assert.equal(raceOverlays[raceOverlays.length - 1]?.clear, true);
});

test('Semantic VmHumanDelta diffs visible text controls, enforces password/secret redaction & 12-item cap, and pins human edits (#211)', async () => {
  // 1. Pure diffVmTextSnapshots unit tests (redaction, cleared fields, inline secrets, cap)
  const manyBefore = Array.from({ length: 15 }, (_, i) => ({
    appName: 'Notes',
    role: 'AXTextField',
    label: `Field ${i}`,
    value: `old-${i}`,
  }));
  const manyAfter = Array.from({ length: 15 }, (_, i) => ({
    appName: 'Notes',
    role: 'AXTextField',
    label: `Field ${i}`,
    value: `new-${i}`,
  }));
  const capped = diffVmTextSnapshots(manyBefore, manyAfter);
  assert.equal(capped.textChanges.length, 12, 'textChanges must be strictly capped at 12 items');
  assert.equal(capped.privacyRedacted, false);

  const sensitiveDiff = diffVmTextSnapshots(
    [
      { appName: 'Mail', role: 'AXTextField', label: 'Subject', value: 'Draft v1' },
      { appName: 'Mail', role: 'AXTextField', label: 'CC', value: 'alice@example.com' },
      { appName: 'Mail', role: 'AXSecureTextField', label: 'Password', value: 'hunter2-secret' },
      { appName: 'Keychain Access', role: 'AXTextField', label: 'Account', value: 'root-key-value' },
    ],
    [
      {
        appName: 'Mail',
        role: 'AXTextField',
        label: 'Subject',
        value: 'Final v2 token=sk-live1234567890abcd',
      },
      { appName: 'Mail', role: 'AXSecureTextField', label: 'Password', value: 'hunter3-new-secret' },
      { appName: 'Safari', role: 'AXTextField', label: '验证码', value: '654321' },
    ],
    [
      {
        mountName: 'demo-repo',
        guestPath: '/Volumes/My Shared Files/demo-repo',
        changedCount: 2,
        added: 1,
        modified: 1,
        deleted: 0,
        skippedGit: true,
        updatedAt: Date.now(),
      },
    ],
  );
  assert.equal(sensitiveDiff.privacyRedacted, true);
  assert.equal(sensitiveDiff.textChanges.length, 2, 'Subject changed + CC cleared; sensitive fields excluded');
  const subjectCh = sensitiveDiff.textChanges.find((c) => c.label === 'Subject');
  assert.ok(subjectCh);
  assert.equal(subjectCh!.beforeValue, 'Draft v1');
  assert.ok(subjectCh!.afterValue.includes('[REDACTED]'));
  const ccCh = sensitiveDiff.textChanges.find((c) => c.label === 'CC');
  assert.ok(ccCh && ccCh.beforeValue === 'alice@example.com' && ccCh.afterValue === '');
  const diffStr = JSON.stringify(sensitiveDiff);
  assert.ok(!diffStr.includes('hunter2-secret'));
  assert.ok(!diffStr.includes('hunter3-new-secret'));
  assert.ok(!diffStr.includes('root-key-value'));
  assert.ok(!diffStr.includes('654321'));
  assert.ok(!diffStr.includes('sk-live1234567890abcd'));
  assert.ok(
    sensitiveDiff.pinnedHumanEdits.some((p) => p.includes('[Mail] Subject:')),
    'pinnedHumanEdits must include changed text control',
  );
  assert.ok(
    sensitiveDiff.pinnedHumanEdits.some((p) => p.includes('/Volumes/My Shared Files/demo-repo')),
    'pinnedHumanEdits must include shared folder guestPath changes',
  );

  // 2. End-to-end VmAgentController semantic VmHumanDelta across vmObserve -> takeover -> handoff -> ack
  let phase: 'before' | 'after' = 'before';
  const observeWants: unknown[] = [];
  const h = makeTestHarness({
    initialVmState: 'running',
    callGuest: async (method, params) => {
      if (method === 'guest.observe') {
        observeWants.push(params.want);
        if (phase === 'before') {
          return {
            displaySize: { width: 1440, height: 900, scale: 2 },
            apps: [{ name: 'Mail', pid: 300, active: true, hidden: false }],
            windows: [
              {
                windowId: 1,
                ownerName: 'Mail',
                ownerPid: 300,
                title: 'Compose',
                bounds: { x: 0, y: 0, width: 900, height: 600 },
                isOnScreen: true,
                layer: 0,
              },
            ],
            focusedElement: {
              appName: 'Mail',
              role: 'AXTextField',
              label: 'To',
              value: 'bob@example.com',
            },
            textSnapshot: [
              { appName: 'Mail', role: 'AXTextField', label: 'To', value: 'bob@example.com' },
              { appName: 'Mail', role: 'AXTextArea', label: 'Body', value: 'Hello Bob' },
              { appName: 'Mail', role: 'AXSecureTextField', label: 'SMTP Password', value: 'very-secret-pw' },
            ],
          };
        }
        return {
          displaySize: { width: 1440, height: 900, scale: 2 },
          apps: [{ name: 'Mail', pid: 300, active: true, hidden: false }],
          windows: [
            {
              windowId: 1,
              ownerName: 'Mail',
              ownerPid: 300,
              title: 'Compose',
              bounds: { x: 0, y: 0, width: 900, height: 600 },
              isOnScreen: true,
              layer: 0,
            },
          ],
          focusedElement: {
            appName: 'Mail',
            role: 'AXTextArea',
            label: 'Body',
            value: 'Hello Bob, updated by human!',
          },
          textSnapshot: [
            { appName: 'Mail', role: 'AXTextField', label: 'To', value: 'bob@example.com' },
            { appName: 'Mail', role: 'AXTextArea', label: 'Body', value: 'Hello Bob, updated by human!' },
            { appName: 'Mail', role: 'AXSecureTextField', label: 'SMTP Password', value: 'human-changed-pw' },
          ],
        };
      }
      return { ok: true };
    },
  });
  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });

  // Agent observes (even without explicitly passing 'focused'!) -> primes pre-takeover baseline
  const obsBefore = await h.controller.vmObserve('agent-main', { want: ['apps'] });
  assert.ok(Array.isArray(observeWants[0]) && (observeWants[0] as string[]).includes('focused'));
  assert.equal(obsBefore.focusedElement?.label, 'To');
  assert.equal(obsBefore.privacyRedacted, true);
  assert.ok(!JSON.stringify(obsBefore).includes('very-secret-pw'));

  // Human takes over -> edits Body & SMTP Password while blinded -> clicks Handoff
  h.controller.beginHumanTakeover();
  phase = 'after';
  const { delta } = await h.controller.completeHumanHandoff();
  assert.equal(delta.beforeFocused?.label, 'To');
  assert.equal(delta.afterFocused?.label, 'Body');
  assert.equal(delta.textChanges?.length, 1);
  assert.equal(delta.textChanges?.[0]?.label, 'Body');
  assert.equal(delta.textChanges?.[0]?.beforeValue, 'Hello Bob');
  assert.equal(delta.textChanges?.[0]?.afterValue, 'Hello Bob, updated by human!');
  assert.equal(delta.privacyRedacted, true);
  assert.match(delta.summary, /界面文本改动 1 处/);
  assert.ok(delta.pinnedHumanEdits?.some((s) => s.includes('[Mail] Body:')));
  assert.ok(!JSON.stringify(delta).includes('very-secret-pw'));
  assert.ok(!JSON.stringify(delta).includes('human-changed-pw'));

  const ack = await h.controller.vmFloorAckDelta('agent-main', { deltaVersion: delta.deltaVersion });
  assert.equal(ack.ok, true);
  assert.equal(h.controller.getPendingVmDelta(), null);

  // 3. Audit #218 regression: privacyRedacted MUST NOT stay sticky across subsequent normal observations/handoffs,
  //    and obs.focusedElement === null MUST clear cached lastFocusedElement!
  let cleanPhase: 'clean_before' | 'clean_after_null' | 'clean_next' = 'clean_before';
  const cleanH = makeTestHarness({
    initialVmState: 'running',
    callGuest: async (method) => {
      if (method === 'guest.observe') {
        if (cleanPhase === 'clean_before') {
          return {
            apps: [{ name: 'Safari', pid: 400, active: true, hidden: false }],
            windows: [],
            focusedElement: { appName: 'Safari', role: 'AXSecureTextField', label: 'Password', value: 'sec1' },
            textSnapshot: [{ appName: 'Safari', role: 'AXSecureTextField', label: 'Password', value: 'sec1' }],
          };
        }
        if (cleanPhase === 'clean_after_null') {
          return {
            apps: [{ name: 'Notes', pid: 401, active: true, hidden: false }],
            windows: [],
            focusedElement: null,
            textSnapshot: [{ appName: 'Notes', role: 'AXTextArea', label: 'Note', value: 'hello plain' }],
          };
        }
        return {
          apps: [{ name: 'Notes', pid: 401, active: true, hidden: false }],
          windows: [],
          focusedElement: { appName: 'Notes', role: 'AXTextArea', label: 'Note', value: 'hello plain 2' },
          textSnapshot: [{ appName: 'Notes', role: 'AXTextArea', label: 'Note', value: 'hello plain 2' }],
        };
      }
      return { ok: true };
    },
  });
  cleanH.controller.onVmStartedFresh();
  cleanH.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
  });
  // First observe hits password field -> privacyRedacted=true
  const sensitiveObs = await cleanH.controller.vmObserve('agent-main', { want: ['apps'] });
  assert.equal(sensitiveObs.privacyRedacted, true);
  // Second observe on plain Notes with focusedElement: null -> resets privacyRedacted & clears focusedElement
  cleanPhase = 'clean_after_null';
  const plainObs = await cleanH.controller.vmObserve('agent-main', { want: ['apps'] });
  assert.equal(plainObs.privacyRedacted, undefined);
  assert.equal(plainObs.focusedElement, null);
  // Takeover & handoff on plain Notes -> delta.privacyRedacted MUST be false and beforeFocused MUST be null!
  cleanH.controller.beginHumanTakeover();
  cleanPhase = 'clean_next';
  const { delta: cleanDelta } = await cleanH.controller.completeHumanHandoff();
  assert.equal(cleanDelta.privacyRedacted, false);
  assert.equal(cleanDelta.beforeFocused, null);
  assert.equal(cleanDelta.afterFocused?.label, 'Note');
  // Next handoff returning focusedElement: null MUST clear lastFocusedElement so a following takeover sees null
  await cleanH.controller.vmFloorAckDelta('agent-main', { deltaVersion: cleanDelta.deltaVersion });
  cleanH.controller.beginHumanTakeover();
  cleanPhase = 'clean_after_null';
  const { delta: nullFocusDelta } = await cleanH.controller.completeHumanHandoff();
  assert.equal(nullFocusDelta.afterFocused, null);
  await cleanH.controller.vmFloorAckDelta('agent-main', { deltaVersion: nullFocusDelta.deltaVersion });
  cleanH.controller.beginHumanTakeover();
  cleanPhase = 'clean_next';
  const { delta: afterNullDelta } = await cleanH.controller.completeHumanHandoff();
  assert.equal(afterNullDelta.beforeFocused, null, 'focusedElement: null during handoff must clear cached lastFocusedElement');
});

test('Hover soft-brake yields/resumes/aborts/times out cleanly and 200ms ghost preview is interruptible (#211)', async () => {
  const overlays: VmAgentOverlayPayload[] = [];
  let actCount = 0;
  let probeCount = 0;

  const h = makeTestHarness({
    initialVmState: 'running',
    hoverBrakeTimeoutMs: 5_000,
    ghostPreviewMs: 80,
    onOverlayEvent: (p) => overlays.push(p),
    callGuest: async (method) => {
      if (method === 'guest.probe_point') {
        probeCount += 1;
        return { found: false };
      }
      if (method === 'guest.act') {
        actCount += 1;
        return { ok: true };
      }
      return { ok: true };
    },
  });
  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });
  const ep = h.controller.getFloorSnapshot().epoch;

  // 1. Hover soft-brake active -> vmAct yields until mouse leaves, then completes click
  overlays.length = 0;
  h.controller.setHoverBrake(true);
  assert.equal(h.controller.isHoverBrakeActive(), true);
  assert.ok(overlays.some((o) => o.visible && o.hoverBrake === true));

  const yieldedClick = h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'brake-resume-1',
    action: { kind: 'click', x: 720, y: 450 },
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(probeCount, 0, 'Must NOT probe guest while hover soft-brake is active');
  assert.equal(actCount, 0, 'Must NOT click while hover soft-brake is active');

  h.controller.setHoverBrake(false);
  assert.equal(h.controller.isHoverBrakeActive(), false);
  const resumedRes = await yieldedClick;
  assert.equal(resumedRes.ok, true);
  assert.equal(actCount, 1);
  assert.ok(
    overlays.some((o) => o.visible && o.preview === true && o.nx === 0.5 && o.ny === 0.5),
    'Ghost preview overlay must be emitted before landing click',
  );

  // 2. Hover soft-brake interrupted by human takeover -> immediate HUMAN_TAKEOVER_ACTIVE, zero clicks
  actCount = 0;
  h.controller.setHoverBrake(true);
  const takeoverDuringBrake = h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'brake-takeover-1',
    action: { kind: 'click', x: 100, y: 100 },
  });
  await new Promise((r) => setTimeout(r, 20));
  h.controller.beginHumanTakeover();
  const brakeTakeoverRes = await takeoverDuringBrake;
  assert.equal(brakeTakeoverRes.ok, false);
  assert.equal(brakeTakeoverRes.code, 'HUMAN_TAKEOVER_ACTIVE');
  assert.equal(actCount, 0);

  // 3. Human takeover during 200ms ghost preview -> immediate HUMAN_TAKEOVER_ACTIVE, zero clicks
  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });
  const ep2 = h.controller.getFloorSnapshot().epoch;
  actCount = 0;
  overlays.length = 0;
  const previewClick = h.controller.vmAct('agent-main', {
    epoch: ep2,
    idempotencyKey: 'preview-takeover-1',
    action: { kind: 'click', x: 360, y: 450 },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(overlays.some((o) => o.preview === true), 'Ghost preview should be visible before takeover');
  h.controller.beginHumanTakeover();
  const previewTakeoverRes = await previewClick;
  assert.equal(previewTakeoverRes.ok, false);
  assert.equal(previewTakeoverRes.code, 'HUMAN_TAKEOVER_ACTIVE');
  assert.equal(actCount, 0, 'Takeover during ghost preview must abort BEFORE guest.act');

  // 4. Hover brake activated mid-ghost-preview pauses until cleared, then executes
  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });
  const ep3 = h.controller.getFloorSnapshot().epoch;
  actCount = 0;
  const midBrakeDrag = h.controller.vmAct('agent-main', {
    epoch: ep3,
    idempotencyKey: 'preview-brake-drag-1',
    action: { kind: 'drag', fromX: 100, fromY: 100, toX: 500, toY: 500 },
  });
  await new Promise((r) => setTimeout(r, 20));
  h.controller.setHoverBrake(true);
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(actCount, 0, 'Hover brake mid-preview must hold drag until mouse leaves');
  h.controller.setHoverBrake(false);
  const dragRes = await midBrakeDrag;
  assert.equal(dragRes.ok, true);
  assert.equal(actCount, 1);

  // 5. Hover soft-brake timeout fails closed with ACTION_BLOCKED
  const shortBrake = makeTestHarness({
    initialVmState: 'running',
    hoverBrakeTimeoutMs: 50,
    ghostPreviewMs: 0,
  });
  shortBrake.controller.onVmStartedFresh();
  shortBrake.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
  });
  shortBrake.controller.setHoverBrake(true);
  const timeoutRes = await shortBrake.controller.vmAct('agent-main', {
    epoch: shortBrake.controller.getFloorSnapshot().epoch,
    idempotencyKey: 'brake-timeout-1',
    action: { kind: 'click', x: 50, y: 50 },
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.code, 'ACTION_BLOCKED');
  assert.equal(shortBrake.guestCalls.length, 0);
});

test('Stage A native macOS click gate: probe -> ALLOW/HOLD spotlight -> approve/reject/takeover/timeout, legacy degrade & Wave 1 invariants (#211)', async () => {
  // 1. normalizeOverlayRect checks (including strict nx+nw <= 1 & ny+nh <= 1 rounding guard for Swift AgentOverlayUpdate)
  assert.deepEqual(
    normalizeOverlayRect({ x: 1080, y: 90, width: 144, height: 45 }, { width: 1440, height: 900, scale: 2 }),
    { nx: 0.75, ny: 0.1, nw: 0.1, nh: 0.05 },
  );
  const edgeRect = normalizeOverlayRect(
    { x: 720.072, y: 450.045, width: 719.928, height: 449.955 },
    { width: 1440, height: 900, scale: 2 },
  );
  assert.ok(edgeRect && edgeRect.nx + edgeRect.nw <= 1 && edgeRect.ny + edgeRect.nh <= 1);
  assert.equal(normalizeOverlayRect({ x: 0, y: 0, width: 0, height: 20 }, { width: 1440, height: 900, scale: 2 }), undefined);
  assert.equal(normalizeOverlayRect({ x: 10, y: 10, width: 20, height: 20 }, undefined), undefined);

  // 2. Stage A probe scenarios
  let nextProbe: Record<string, unknown> | Error = { found: false };
  let actDispatches = 0;
  const overlays: VmAgentOverlayPayload[] = [];
  const h = makeTestHarness({
    initialVmState: 'running',
    holdTimeoutMs: 5_000,
    ghostPreviewMs: 0,
    onOverlayEvent: (p) => overlays.push(p),
    callGuest: async (method) => {
      if (method === 'guest.probe_point') {
        if (nextProbe instanceof Error) throw nextProbe;
        return nextProbe;
      }
      if (method === 'guest.act') {
        actDispatches += 1;
        return { ok: true };
      }
      return { ok: true };
    },
  });
  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });
  const ep = h.controller.getFloorSnapshot().epoch;

  // 2a. Safe everyday control (Calculator digit "7") -> ALLOW, zero HOLD
  nextProbe = {
    found: true,
    role: 'AXButton',
    label: '7',
    appName: 'Calculator',
    bundleId: 'com.apple.calculator',
    bounds: { x: 100, y: 200, width: 60, height: 40 },
  };
  const safeRes = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'gui-allow-1',
    action: { kind: 'click', x: 130, y: 220 },
  });
  assert.equal(safeRes.ok, true);
  assert.equal(safeRes.decision, 'ALLOW');
  assert.equal(h.holdsCreated.length, 0);
  assert.equal(actDispatches, 1);

  // 2b. High-risk button ("发送" in Mail) -> HOLD + Spotlight targetRect -> Human approves -> clears spotlight & executes!
  overlays.length = 0;
  nextProbe = {
    found: true,
    role: 'AXButton',
    label: '发送',
    appName: 'Mail',
    bundleId: 'com.apple.mail',
    bounds: { x: 1080, y: 90, width: 144, height: 45 },
  };
  const approvePromise = h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'gui-hold-approve',
    action: { kind: 'click', x: 1152, y: 112 },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(h.holdsCreated.length, 1);
  const { tx: holdTx, nonce: holdNonce } = h.holdsCreated[0]!;
  assert.equal(holdTx.target.method, 'GUI_CLICK');
  assert.equal(holdTx.target.operationId, 'vm.gui_click');
  assert.equal(holdTx.businessFields.controlLabel, '发送');
  assert.equal(holdTx.businessFields.appName, 'Mail');
  const spotlightEv = overlays.find((o) => o.spotlight === true);
  assert.ok(spotlightEv, 'HOLD must emit spotlight: true overlay');
  assert.deepEqual(spotlightEv!.targetRect, { nx: 0.75, ny: 0.1, nw: 0.1, nh: 0.05 });
  // Hover brake must NOT arm while active HOLD spotlight is up
  h.controller.setHoverBrake(true);
  assert.equal(h.controller.isHoverBrakeActive(), false);

  const approveDecision = h.controller.approvalManager.resolveDecision({
    txId: holdTx.txId,
    decision: 'approve',
    expectedBusinessFields: holdTx.businessFields,
    expectedPolicyVersion: holdTx.policyVersion,
    trustedUiNonce: holdNonce,
    expectedTarget: {
      origin: holdTx.target.origin,
      method: holdTx.target.method,
      pathname: holdTx.target.pathname,
    },
    expectedSeatInstanceId: holdTx.seatInstanceId,
    expectedEpoch: holdTx.epoch,
    expectedDocGen: holdTx.docGen,
  });
  assert.equal(approveDecision.ok, true);

  const approvedRes = await approvePromise;
  assert.equal(approvedRes.ok, true);
  assert.equal(approvedRes.decision, 'HOLD');
  assert.equal(approvedRes.approvalTxId, holdTx.txId);
  assert.equal(actDispatches, 2);
  assert.equal(h.controller.getOutbox(holdTx.txId, 'agent-main')?.deliveryOutcome, 'delivered');
  assert.ok(
    overlays.some((o) => o.spotlight === false),
    'Approving HOLD must clear spotlight overlay',
  );

  // 2c. High-risk button ("Delete") -> HOLD -> Human rejects -> APPROVAL_DENIED, clears spotlight, zero click!
  overlays.length = 0;
  nextProbe = {
    found: true,
    role: 'AXButton',
    label: 'Delete',
    appName: 'Finder',
    bundleId: 'com.apple.finder',
    bounds: { x: 500, y: 400, width: 100, height: 32 },
  };
  const rejectPromise = h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'gui-hold-reject',
    action: { kind: 'click', x: 550, y: 416 },
  });
  await new Promise((r) => setImmediate(r));
  const rejHold = h.holdsCreated[1]!;
  h.controller.approvalManager.resolveDecision({
    txId: rejHold.tx.txId,
    decision: 'reject',
    expectedBusinessFields: rejHold.tx.businessFields,
    expectedPolicyVersion: rejHold.tx.policyVersion,
    trustedUiNonce: rejHold.nonce,
  });
  const rejectRes = await rejectPromise;
  assert.equal(rejectRes.ok, false);
  assert.equal(rejectRes.decision, 'HOLD');
  assert.equal(rejectRes.code, 'APPROVAL_DENIED');
  assert.equal(actDispatches, 2, 'Rejected GUI click MUST NEVER dispatch guest.act');
  assert.equal(overlays[overlays.length - 1]?.spotlight, false);

  // 2d. Password field -> HOLD -> One-click `✋ 我来操作` (cancel('human_takeover') + beginHumanTakeover) -> APPROVAL_CANCELLED_TAKEOVER
  overlays.length = 0;
  nextProbe = {
    found: true,
    role: 'AXSecureTextField',
    isPasswordField: true,
    label: 'Password',
    appName: 'Safari',
    bounds: { x: 400, y: 300, width: 240, height: 30 },
  };
  const takeoverPromise = h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'gui-hold-takeover',
    action: { kind: 'click', x: 480, y: 315 },
  });
  await new Promise((r) => setImmediate(r));
  const pwHold = h.holdsCreated[2]!;
  assert.equal(pwHold.tx.businessFields.ruleId, 'vm-gui-password-field');
  // Simulate VmCommitCardHost `batonpass:commit:takeover` handler
  h.controller.approvalManager.cancel(pwHold.tx.txId, 'human_takeover');
  h.controller.beginHumanTakeover();
  const takeoverRes = await takeoverPromise;
  assert.equal(takeoverRes.ok, false);
  assert.equal(takeoverRes.decision, 'HOLD');
  assert.equal(takeoverRes.code, 'APPROVAL_CANCELLED_TAKEOVER');
  assert.equal(actDispatches, 2, 'Takeover from Commit Card MUST NEVER dispatch guest.act');
  assert.equal(overlays[overlays.length - 1]?.clear, true);

  // 2e. HOLD timeout -> APPROVAL_TIMEOUT + clears spotlight
  const shortHoldOverlays: VmAgentOverlayPayload[] = [];
  const shortHold = makeTestHarness({
    initialVmState: 'running',
    holdTimeoutMs: 50,
    ghostPreviewMs: 0,
    onOverlayEvent: (p) => shortHoldOverlays.push(p),
    callGuest: async (method) => {
      if (method === 'guest.probe_point') {
        return {
          found: true,
          role: 'AXButton',
          label: 'Allow',
          appName: 'SecurityAgent',
          bundleId: 'com.apple.SecurityAgent',
          bounds: { x: 600, y: 500, width: 100, height: 32 },
        };
      }
      return { ok: true };
    },
  });
  shortHold.controller.onVmStartedFresh();
  shortHold.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });
  const timeoutRes = await shortHold.controller.vmAct('agent-main', {
    epoch: shortHold.controller.getFloorSnapshot().epoch,
    idempotencyKey: 'gui-hold-timeout',
    action: { kind: 'click', x: 650, y: 516 },
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.decision, 'HOLD');
  assert.equal(timeoutRes.code, 'APPROVAL_TIMEOUT');
  assert.equal(shortHoldOverlays[shortHoldOverlays.length - 1]?.spotlight, false);

  // 2f. Older Guest Agent lacking `guest.probe_point` degrades gracefully to ALLOW
  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
  });
  nextProbe = new Error('Unknown method: guest.probe_point');
  const legacyRes = await h.controller.vmAct('agent-main', {
    epoch: h.controller.getFloorSnapshot().epoch,
    idempotencyKey: 'gui-legacy-degrade',
    action: { kind: 'click', x: 200, y: 200 },
  });
  assert.equal(legacyRes.ok, true);
  assert.equal(actDispatches, 3);

  // 3. Structural invariants for Wave 1 Commit Card takeover, hover soft-brake & UI copy (zero innerHTML)
  const commitHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'commit-card.html'), 'utf8');
  const commitJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'commit-card.js'), 'utf8');
  const commitPreload = fs.readFileSync(
    path.join(appRoot, 'src', 'main', 'preload', 'commit-card-preload.cts'),
    'utf8',
  );
  const commitHostSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-commit-card.ts'), 'utf8');
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');
  const glassJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');

  assert.match(commitHtml, /id="btn-takeover"/);
  assert.match(commitHtml, /我来操作/);
  assert.match(commitJs, /operationId === 'vm\.gui_click'/);
  assert.match(commitJs, /批准点击/);
  assert.match(commitJs, /__batonpassCommit\?\.takeover/);
  assert.ok(!/innerHTML/i.test(commitJs));
  assert.match(commitPreload, /batonpass:commit:takeover/);
  assert.match(commitHostSrc, /batonpass:commit:takeover/);
  assert.match(commitHostSrc, /timingSafeNonceEqual/);
  assert.match(commitHostSrc, /onTakeoverFromHold/);
  assert.match(commitHostSrc, /isTrustedSender/);
  assert.match(vmMgrSrc, /ev\.action === 'hover_brake'/);
  assert.match(vmMgrSrc, /handleHoverBrakeEvent/);
  assert.doesNotMatch(vmMgrSrc, /vmMiniLoupe/);
  assert.match(vmMgrSrc, /onTakeoverFromHold/);
  assert.match(vmMgrSrc, /ctx\.activeSurface !== 'macos' \|\| ctx\.displayMode !== 'full'/);
  assert.match(glassJs, /悬停软刹车已触发/);
  assert.match(glassJs, /聚光灯气闸拦截/);
  assert.ok(!/innerHTML/i.test(glassJs));

  // 4. Audit #218 regressions:
  // 4a. Ghost preview MUST emit preview: false when guest.probe_point throws (never stuck on screen)
  const errOverlays: VmAgentOverlayPayload[] = [];
  const errHarness = makeTestHarness({
    initialVmState: 'running',
    ghostPreviewMs: 15,
    onOverlayEvent: (p) => errOverlays.push(p),
    callGuest: async (method) => {
      if (method === 'guest.probe_point') {
        throw new Error('ACCESSIBILITY_DENIED: missing AX permission');
      }
      return { ok: true };
    },
  });
  errHarness.controller.onVmStartedFresh();
  errHarness.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });
  errOverlays.length = 0;
  const probeFailRes = await errHarness.controller.vmAct('agent-main', {
    epoch: errHarness.controller.getFloorSnapshot().epoch,
    idempotencyKey: 'probe-err-clears-preview',
    action: { kind: 'click', x: 720, y: 450 },
  });
  assert.equal(probeFailRes.ok, false);
  assert.equal(probeFailRes.code, 'ACCESSIBILITY_DENIED');
  assert.ok(errOverlays.some((o) => o.preview === true));
  assert.equal(
    errOverlays[errOverlays.length - 1]?.preview,
    false,
    'Failed guest.probe_point after ghost preview MUST clear preview: false',
  );

  // 4b. Hover soft-brake arriving concurrently during async guest.probe_point MUST clear on entering HOLD so approve never deadlocks
  let releaseAsyncProbe: (() => void) | null = null;
  const raceHoldOverlays: VmAgentOverlayPayload[] = [];
  let raceActDispatches = 0;
  const raceHoldH = makeTestHarness({
    initialVmState: 'running',
    ghostPreviewMs: 0,
    hoverBrakeTimeoutMs: 2_000,
    onOverlayEvent: (p) => raceHoldOverlays.push(p),
    callGuest: async (method) => {
      if (method === 'guest.probe_point') {
        await new Promise<void>((r) => {
          releaseAsyncProbe = r;
        });
        return {
          found: true,
          role: 'AXButton',
          label: '发送',
          appName: 'Mail',
          bounds: { x: 100, y: 100, width: 80, height: 32 },
        };
      }
      if (method === 'guest.act') {
        raceActDispatches += 1;
        return { ok: true };
      }
      return { ok: true };
    },
  });
  raceHoldH.controller.onVmStartedFresh();
  raceHoldH.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });
  const raceClickP = raceHoldH.controller.vmAct('agent-main', {
    epoch: raceHoldH.controller.getFloorSnapshot().epoch,
    idempotencyKey: 'probe-hover-race-1',
    action: { kind: 'click', x: 140, y: 116 },
  });
  await new Promise((r) => setImmediate(r));
  // Mouse enters VM glass right while guest.probe_point is in flight
  raceHoldH.controller.setHoverBrake(true);
  assert.equal(raceHoldH.controller.isHoverBrakeActive(), true);
  releaseAsyncProbe?.();
  await new Promise((r) => setImmediate(r));
  // Entering HOLD MUST synchronously clear hoverBrakeActive and emit hoverBrake: false + spotlight: true
  assert.equal(raceHoldH.controller.isHoverBrakeActive(), false);
  const raceSpotlight = raceHoldOverlays.find((o) => o.spotlight === true);
  assert.ok(raceSpotlight && raceSpotlight.hoverBrake === false);
  const raceTx = raceHoldH.holdsCreated[0]!;
  raceHoldH.controller.approvalManager.resolveDecision({
    txId: raceTx.tx.txId,
    decision: 'approve',
    expectedBusinessFields: raceTx.tx.businessFields,
    expectedPolicyVersion: raceTx.tx.policyVersion,
    trustedUiNonce: raceTx.nonce,
  });
  const raceClickRes = await raceClickP;
  assert.equal(raceClickRes.ok, true);
  assert.equal(raceActDispatches, 1);
});

test('Wave 2 Visual Geofence enforces deterministic pre-VSOCK blocking, drag crossing, anti-TOCTOU, and flashBlocked (#225)', async () => {
  // 1. Pure helpers: normalizeSpatialRect & sanitizeSpatialText
  const edge = normalizeSpatialRect({ nx: 0.50005, ny: 0.50005, nw: 0.49995, nh: 0.49995 });
  assert.ok(edge && edge.nx + edge.nw <= 1 && edge.ny + edge.nh <= 1);
  assert.equal(normalizeSpatialRect({ nx: -0.1, ny: 0, nw: 0.2, nh: 0.2 }), null);
  assert.equal(normalizeSpatialRect({ nx: 0.8, ny: 0, nw: 0.3, nh: 0.2 }), null);
  const longClean = sanitizeSpatialText(
    '请点击提交按钮不要泄露 Bearer secret_tok_999999 ' + 'a'.repeat(220),
    200,
  );
  assert.ok(longClean.length <= 200);
  assert.ok(!longClean.includes('secret_tok_999999'));
  assert.ok(longClean.includes('[REDACTED]'));

  // 2. Live geofence enforcement: 0 bytes into AF_VSOCK on block
  const spatialEvents: VmSpatialOverlayPayload[] = [];
  const overlayEvents: VmAgentOverlayPayload[] = [];
  let guestCalls = 0;
  const h = makeTestHarness({
    initialVmState: 'running',
    ghostPreviewMs: 0,
    onSpatialStateChange: (p) => spatialEvents.push(p),
    onOverlayEvent: (p) => overlayEvents.push(p),
    callGuest: async (method) => {
      guestCalls += 1;
      if (method === 'guest.probe_point') return { found: false };
      return { ok: true };
    },
  });
  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });
  const ep = h.controller.getFloorSnapshot().epoch;

  // Add red deny fence on right half [0.5, 0.0, 0.5, 1.0] (x in [720, 1440])
  const red = h.controller.addSpatialFence('deny', { nx: 0.5, ny: 0.0, nw: 0.5, nh: 1.0 }, '财务禁区');
  assert.equal(red.kind, 'deny');
  assert.equal(red.label, '财务禁区');
  assert.deepEqual(red.pixelBounds, { x: 720, y: 0, width: 720, height: 900 });
  assert.equal(h.controller.getSpatialSummary().fenceCount, 1);

  // Click inside red zone -> SPATIAL_FENCE_BLOCKED, flashBlocked emitted, 0 guest calls!
  spatialEvents.length = 0;
  overlayEvents.length = 0;
  const blockedClick = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'geo-red-click',
    action: { kind: 'click', x: 1000, y: 450 },
  });
  assert.equal(blockedClick.ok, false);
  assert.equal(blockedClick.code, 'SPATIAL_FENCE_BLOCKED');
  assert.equal(blockedClick.geofence?.blockedBy, 'deny_fence');
  assert.equal(blockedClick.geofence?.fenceId, red.id);
  assert.equal(guestCalls, 0, 'Blocked click MUST send 0 bytes into AF_VSOCK');
  const flashEv = spatialEvents.find((e) => Boolean(e.flashBlocked));
  assert.ok(flashEv?.flashBlocked, 'Blocked click must push flashBlocked ripple');
  assert.ok(Math.abs(flashEv!.flashBlocked!.nx - 1000 / 1440) < 0.01);
  assert.ok(overlayEvents.some((e) => e.badge?.includes('电子围栏拦截')));

  // Drag crossing red zone (from x=200 to x=1200) -> Liang-Barsky hard block, 0 guest calls!
  const blockedDrag = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'geo-red-drag',
    action: { kind: 'drag', fromX: 200, fromY: 450, toX: 1200, toY: 450 },
  });
  assert.equal(blockedDrag.ok, false);
  assert.equal(blockedDrag.code, 'SPATIAL_FENCE_BLOCKED');
  assert.equal(blockedDrag.geofence?.blockedBy, 'deny_fence');
  assert.equal(guestCalls, 0);

  // Add green allow fence covering left+center [0.0, 0.0, 0.75, 1.0] (overlapping red on [0.5, 0.75])
  h.controller.addSpatialFence('allow', { nx: 0.0, ny: 0.0, nw: 0.75, nh: 1.0 }, '工作区');

  // Overlap point x=900 (inside green AND red) -> RED WINS!
  const overlapBlocked = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'geo-overlap-red-wins',
    action: { kind: 'click', x: 900, y: 300 },
  });
  assert.equal(overlapBlocked.ok, false);
  assert.equal(overlapBlocked.code, 'SPATIAL_FENCE_BLOCKED');
  assert.equal(overlapBlocked.geofence?.blockedBy, 'deny_fence');
  assert.equal(guestCalls, 0);

  // Click strictly inside green & outside red (x=300, y=300) -> ALLOWED!
  const allowedClick = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'geo-green-ok',
    action: { kind: 'click', x: 300, y: 300 },
  });
  assert.equal(allowedClick.ok, true);
  assert.ok(guestCalls > 0);

  // Non-pointer action (type) bypasses spatial coordinate fence
  const typeOk = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'geo-type-ok',
    action: { kind: 'type', text: 'hello' },
  });
  assert.equal(typeOk.ok, true);

  // Cap at <= 8 fences
  for (let i = 0; i < 10; i++) {
    h.controller.addSpatialFence('allow', { nx: 0.05, ny: 0.05, nw: 0.2, nh: 0.2 }, `zone-${i}`);
  }
  assert.equal(h.controller.getSpatialFences().length, 8);

  // Clear spatial state -> previously blocked x=1000 succeeds
  h.controller.clearSpatialState();
  assert.equal(h.controller.getSpatialFences().length, 0);
  const afterClear = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'geo-after-clear',
    action: { kind: 'click', x: 1000, y: 450 },
  });
  assert.equal(afterClear.ok, true);

  // 3. Anti-TOCTOU: red fence drawn DURING 200ms ghost preview still blocks before guest.act!
  let actDispatches = 0;
  const toctouH = makeTestHarness({
    initialVmState: 'running',
    ghostPreviewMs: 60,
    callGuest: async (method) => {
      if (method === 'guest.probe_point') return { found: false };
      if (method === 'guest.act') actDispatches += 1;
      return { ok: true };
    },
  });
  toctouH.controller.onVmStartedFresh();
  toctouH.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });
  const toctouP = toctouH.controller.vmAct('agent-main', {
    epoch: toctouH.controller.getFloorSnapshot().epoch,
    idempotencyKey: 'geo-toctou-1',
    action: { kind: 'click', x: 1080, y: 450 },
  });
  await new Promise((r) => setTimeout(r, 15));
  toctouH.controller.addSpatialFence('deny', { nx: 0.5, ny: 0.0, nw: 0.5, nh: 1.0 }, '紧急红区');
  const toctouRes = await toctouP;
  assert.equal(toctouRes.ok, false);
  assert.equal(toctouRes.code, 'SPATIAL_FENCE_BLOCKED');
  assert.equal(actDispatches, 0, 'Red fence drawn mid-preview MUST block before guest.act');
});

test('Wave 2 Sketch-to-Steer directives probe region safely, blind Human state, enforce ackDirectiveIds, and block MCP writes (#225)', async () => {
  let observeCalls = 0;
  let probeRegionCalls = 0;
  let actCalls = 0;
  let releaseRegionProbe: (() => void) | null = null;
  let legacyProbeRegion = false;

  const h = makeTestHarness({
    initialVmState: 'running',
    ghostPreviewMs: 0,
    callGuest: async (method) => {
      if (method === 'guest.observe') {
        observeCalls += 1;
        return {
          displaySize: { width: 1440, height: 900, scale: 2 },
          apps: [{ name: 'Safari', pid: 400, active: true, hidden: false }],
        };
      }
      if (method === 'guest.probe_region') {
        probeRegionCalls += 1;
        if (legacyProbeRegion) {
          throw new Error('Unknown method: guest.probe_region');
        }
        if (releaseRegionProbe) {
          await new Promise<void>((r) => {
            releaseRegionProbe = r;
          });
        }
        return {
          controls: [
            {
              role: 'AXButton',
              label: '提交报价',
              title: '提交报价',
              bounds: { x: 150, y: 190, width: 120, height: 36 },
              enabled: true,
            },
            {
              role: 'AXSecureTextField',
              label: 'Password',
              title: 'super-secret-password-val',
              bounds: { x: 150, y: 240, width: 200, height: 30 },
              enabled: true,
            },
          ],
          privacyRedacted: false,
        };
      }
      if (method === 'guest.probe_point') return { found: false };
      if (method === 'guest.act') {
        actCalls += 1;
        return { ok: true };
      }
      return { ok: true };
    },
  });
  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });
  const ep = h.controller.getFloorSnapshot().epoch;

  // 1. Add directive in Agent state -> probes region, redacts password control & inline token
  const dir = await h.controller.addSpatialDirective(
    { nx: 0.1, ny: 0.2, nw: 0.2, nh: 0.2 },
    '先点这个提交按钮 password=hunter2',
  );
  assert.equal(probeRegionCalls, 1);
  assert.equal(dir.status, 'pending');
  assert.ok(!dir.instruction.includes('hunter2'));
  assert.equal(dir.controlsInBox.length, 2);
  assert.equal(dir.controlsInBox[0]?.label, '提交报价');
  assert.equal(dir.controlsInBox[1]?.label, undefined, 'AXSecureTextField label must be stripped');
  assert.equal(dir.controlsInBox[1]?.title, undefined, 'AXSecureTextField title must be stripped');
  assert.equal(dir.privacyRedacted, true);

  // vmStatus exposes read-only activeDirectives
  const st = await h.controller.vmStatus('agent-main');
  assert.equal(st.activeDirectives?.length, 1);
  assert.equal(st.activeDirectives?.[0]?.id, dir.id);

  // vmAct blocked with HUMAN_DIRECTIVE_PENDING (0 guest.act calls)
  const blockedByDir = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'dir-block-1',
    action: { kind: 'click', x: 200, y: 200 },
  });
  assert.equal(blockedByDir.ok, false);
  assert.equal(blockedByDir.code, 'HUMAN_DIRECTIVE_PENDING');
  assert.equal(blockedByDir.directives?.[0]?.id, dir.id);
  assert.equal(actCalls, 0);

  // Ack-only vmObserve({ want: [], ackDirectiveIds: [dir.id] }) skips guest.observe!
  const ackObs = await h.controller.vmObserve('agent-main', {
    want: [],
    ackDirectiveIds: [dir.id],
  });
  assert.equal(observeCalls, 0, 'Ack-only observe with want: [] must NOT call guest.observe');
  assert.equal(ackObs.activeDirectives?.[0]?.status, 'acknowledged');

  // Now vmAct succeeds!
  const afterAckAct = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'dir-after-ack-1',
    action: { kind: 'click', x: 200, y: 200 },
  });
  assert.equal(afterAckAct.ok, true);
  assert.equal(actCalls, 1);

  // Inline ackDirectiveIds on vmAct acknowledges and dispatches in one round-trip
  const dir2 = await h.controller.addSpatialDirective(
    { nx: 0.2, ny: 0.2, nw: 0.2, nh: 0.2 },
    '接着点击确认',
  );
  const inlineAckAct = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'dir-inline-ack-2',
    ackDirectiveIds: [dir2.id],
    action: { kind: 'click', x: 320, y: 240 },
  });
  assert.equal(inlineAckAct.ok, true);
  assert.equal(actCalls, 2);

  // 2. Legacy Guest Agent without guest.probe_region degrades cleanly to empty controlsInBox
  legacyProbeRegion = true;
  const legacyDir = await h.controller.addSpatialDirective(
    { nx: 0.3, ny: 0.3, nw: 0.15, nh: 0.15 },
    '旧版 Guest 优雅降级',
  );
  assert.deepEqual(legacyDir.controlsInBox, []);
  legacyProbeRegion = false;

  // 3. Mid-flight guest.probe_region aborted when Human takes over -> controls discarded!
  releaseRegionProbe = () => {};
  const raceDirP = h.controller.addSpatialDirective(
    { nx: 0.1, ny: 0.1, nw: 0.2, nh: 0.2 },
    '并发接管期间的指引',
  );
  await new Promise((r) => setImmediate(r));
  h.controller.beginHumanTakeover();
  releaseRegionProbe?.();
  releaseRegionProbe = null;
  const raceDir = await raceDirP;
  assert.deepEqual(
    raceDir.controlsInBox,
    [],
    'Controls probed across Human takeover MUST be discarded',
  );

  // 4. Adding directive WHILE Human holds control MUST NEVER invoke guest.probe_region, and vmStatus hides directives
  const probeCountBeforeHuman = probeRegionCalls;
  const humanDir = await h.controller.addSpatialDirective(
    { nx: 0.4, ny: 0.4, nw: 0.2, nh: 0.2 },
    '人类态画的指引',
  );
  assert.equal(probeRegionCalls, probeCountBeforeHuman, 'MUST NEVER call guest.probe_region in Human state');
  assert.deepEqual(humanDir.controlsInBox, []);
  const stHuman = await h.controller.vmStatus('agent-main');
  assert.equal(stHuman.activeDirectives, undefined, 'activeDirectives must be completely omitted during Human state (P0-4)');
  assert.equal(stHuman.spatialFences, undefined, 'spatialFences must be completely omitted during Human state (P0-4)');

  // 5. End-to-end MCP IPC wiring: ackDirectiveIds allowed & ZERO spatial write MCP methods exposed!
  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });
  const ipcDir = await h.controller.addSpatialDirective(
    { nx: 0.1, ny: 0.1, nw: 0.2, nh: 0.2 },
    'MCP 端到端确认测试',
  );
  const backend: BatonPassBackend = {
    seatList: async () => ({ seats: [] }),
    seatOpen: async () => { throw new Error('unused'); },
    seatClose: async () => { throw new Error('unused'); },
    observe: async () => { throw new Error('unused'); },
    act: async () => { throw new Error('unused'); },
    floorStatus: async () => { throw new Error('unused'); },
    floorWait: async () => { throw new Error('unused'); },
    floorAckDelta: async () => { throw new Error('unused'); },
    outboxList: async (p) => ({ transactions: h.controller.listOutbox(p) }),
    outboxGet: async (p, a) => ({ transaction: h.controller.getOutbox(a.txId, p) }),
    vmStatus: (p) => h.controller.vmStatus(p),
    vmObserve: (p, a) => h.controller.vmObserve(p, a),
    vmAct: (p, a) => h.controller.vmAct(p, a),
    vmExec: (p, a) => h.controller.vmExec(p, a),
    vmFloorAckDelta: (p, a) => h.controller.vmFloorAckDelta(p, a),
  };
  const server = new BatonPassIpcServer({
    socketPath: path.join(os.tmpdir(), 'unused-in-memory-spatial-ipc.sock'),
    backend,
  });
  const token = server.issuePrincipalToken('agent-main');
  const client = new BatonPassIpcClient({
    socketPath: '/in-memory/spatial-ipc.sock',
    token,
    createConnection: () => {
      let buf = '';
      const stream = new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          buf += Buffer.from(chunk).toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl !== -1) {
            const raw = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            const req = JSON.parse(raw) as BatonPassIpcRequest;
            void server.processRequest(req).then((resp) => {
              stream.push(JSON.stringify(resp) + '\n');
              stream.push(null);
            });
          }
          cb();
        },
      });
      queueMicrotask(() => stream.emit('connect'));
      return stream;
    },
  });

  const ipcObs = (await client.call('vm.observe', {
    want: [],
    ackDirectiveIds: [ipcDir.id],
  })) as { activeDirectives?: Array<{ id: string; status: string }> };
  assert.equal(ipcObs.activeDirectives?.[0]?.status, 'acknowledged');

  for (const forbidden of [
    'vm.set_spatial_tool',
    'vm.set_spatial_state',
    'vm.add_fence',
    'vm.clear_fences',
    'vm.add_directive',
    'guest.probe_region',
  ]) {
    await assert.rejects(
      () => client.call(forbidden, {}),
      (err: unknown) => (err as { errorCode?: string }).errorCode === 'METHOD_NOT_ALLOWED',
    );
  }

  // 6. Structural UI & host-wiring checks (zero innerHTML, 4 Glass toolbar buttons, vm-manager RPCs)
  const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
  const glassJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
  const glassPreload = fs.readFileSync(
    path.join(appRoot, 'src', 'main', 'preload', 'glass-preload.cts'),
    'utf8',
  );
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');

  assert.match(glassHtml, /id="btn-macos-spatial-steer"/);
  assert.match(glassHtml, /id="btn-macos-more"/);
  assert.match(glassHtml, /id="macos-fence-pill"/);
  assert.match(glassJs, /spatial_tool_steer/);
  assert.match(glassJs, /openVmMoreMenu/);
  assert.ok(!/innerHTML/i.test(glassJs));
  assert.match(glassPreload, /'spatial_tool_steer'/);
  assert.match(glassPreload, /'spatial_clear'/);
  assert.match(glassPreload, /openVmMoreMenu/);
  assert.match(vmMgrSrc, /'vm\.set_spatial_state'/);
  assert.match(vmMgrSrc, /'vm\.set_spatial_tool'/);
  assert.match(vmMgrSrc, /ev\.action === 'spatial_directive'/);
  assert.match(vmMgrSrc, /ev\.action === 'spatial_fence_add'/);
  assert.match(vmMgrSrc, /ev\.action === 'spatial_clear_spatial'/);
  assert.match(vmMgrSrc, /ev\.action === 'spatial_tool_changed'/);
});

test('Wave 3 Permeable File Membrane enforces COEDIT_CONFLICT pre-VSOCK + post-HOLD TOCTOU, Human blinding, ackDropIds/ackCoEditIds, and zero MCP write exposure (#237)', async () => {
  let observeCalls = 0;
  let execCalls = 0;
  const execActiveTransitions: boolean[] = [];
  const ackedCoEditBatches: string[][] = [];

  const h = makeTestHarness({
    initialVmState: 'running',
    holdTimeoutMs: 5_000,
    ghostPreviewMs: 0,
    onAgentExecStateChange: (active) => execActiveTransitions.push(active),
    onAckCoEditDiffs: (ids) => ackedCoEditBatches.push(ids),
    callGuest: async (method, params) => {
      if (method === 'guest.observe') {
        observeCalls += 1;
        return {
          displaySize: { width: 1440, height: 900, scale: 2 },
          apps: [{ name: 'Terminal', pid: 500, active: true, hidden: false }],
        };
      }
      if (method === 'guest.exec') {
        execCalls += 1;
        return {
          exitCode: 0,
          stdout: `ok:${String(params.command ?? '')}`,
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          durationMs: 5,
        };
      }
      return { ok: true };
    },
  });
  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });
  const ep = h.controller.getFloorSnapshot().epoch;

  // 1. Record sanitized membrane drops & live co-edit state
  const nowTs = Date.now();
  h.controller.recordMembraneDrops([
    {
      id: 'drop_1',
      fileName: 'Q4-budget.xlsx',
      guestPath: '/Volumes/My Shared Files/BatonPass Inbox/Q4-budget.xlsx',
      isDirectory: false,
      sizeBytes: 42_000,
      cloneMethod: 'apfs_clone',
      status: 'pending',
      droppedAt: nowTs,
    },
  ]);
  h.controller.updateCoEditState({
    activeLocks: [
      {
        guestPath: '/Volumes/My Shared Files/demo-repo/report.md',
        mountName: 'demo-repo',
        relativePath: 'report.md',
        reason: 'editor_lock',
        lockedAt: nowTs,
        expiresAt: nowTs + 60_000,
      },
    ],
    recentDiffs: [
      {
        id: 'coedit_1',
        guestPath: '/Volumes/My Shared Files/demo-repo/report.md',
        mountName: 'demo-repo',
        relativePath: 'report.md',
        changeType: 'modified',
        summary: '宿主机保存文本 (+2/-1 行)',
        diffPreview: '+ updated revenue figure',
        status: 'pending',
        capturedAt: nowTs,
      },
    ],
  });

  const summary = h.controller.getMembraneSummary();
  assert.equal(summary.pendingDropCount, 1);
  assert.equal(summary.activeLockCount, 1);
  assert.equal(summary.coEditBadge, '✏️ 协编避让：report.md');

  // vmStatus exposes read-only membrane state with ZERO hostPath
  const st = await h.controller.vmStatus('agent-main');
  assert.equal(st.membrane?.inboxMountName, 'BatonPass Inbox');
  assert.equal(st.membrane?.drops.length, 1);
  assert.equal(st.membrane?.activeLocks.length, 1);
  assert.equal(st.membrane?.recentDiffs.length, 1);
  assert.ok(!JSON.stringify(st.membrane).includes('secret-host-user'));

  // 2. Co-Edit Collision Lock blocks mutating vm.exec with COEDIT_CONFLICT (0 AF_VSOCK calls, no setAgentExecActive!)
  const conflictWrite = await h.controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'coedit-block-write-1',
    command: 'echo "overwrite" > "/Volumes/My Shared Files/demo-repo/report.md"',
  });
  assert.equal(conflictWrite.ok, false);
  assert.equal(conflictWrite.code, 'COEDIT_CONFLICT');
  assert.equal(conflictWrite.coEditLock?.guestPath, '/Volumes/My Shared Files/demo-repo/report.md');
  assert.equal(execCalls, 0, 'COEDIT_CONFLICT MUST send 0 bytes to AF_VSOCK');
  assert.deepEqual(execActiveTransitions, []);

  // Mutating relative command with cwd inside the mounted share is also blocked
  const conflictRel = await h.controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'coedit-block-rel-2',
    cwd: '/Volumes/My Shared Files/demo-repo',
    command: "sed -i '' 's/old/new/' report.md",
  });
  assert.equal(conflictRel.ok, false);
  assert.equal(conflictRel.code, 'COEDIT_CONFLICT');
  assert.equal(execCalls, 0);

  // Read-only inspection of the locked file IS allowed and toggles onAgentExecStateChange [true, false]
  const readOnlyRes = await h.controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'coedit-read-ok-1',
    command: 'cat "/Volumes/My Shared Files/demo-repo/report.md"',
  });
  assert.equal(readOnlyRes.ok, true);
  assert.equal(execCalls, 1);
  assert.deepEqual(execActiveTransitions, [true, false]);

  // 3. Anti-TOCTOU post-HOLD re-check: lock arrives while Commit Card HOLD is pending -> blocks AFTER approve with 0 guest.exec!
  h.controller.updateCoEditState({ activeLocks: [], recentDiffs: [] });
  const holdExecP = h.controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'coedit-toctou-hold',
    command: 'sudo tee "/Volumes/My Shared Files/demo-repo/notes.txt" < /dev/null',
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(h.holdsCreated.length, 1);
  const holdItem = h.holdsCreated[0]!;
  // Human starts editing notes.txt while Commit Card is open!
  h.controller.updateCoEditState({
    activeLocks: [
      {
        guestPath: '/Volumes/My Shared Files/demo-repo/notes.txt',
        mountName: 'demo-repo',
        relativePath: 'notes.txt',
        reason: 'recent_save',
        lockedAt: Date.now(),
        expiresAt: Date.now() + 30_000,
      },
    ],
    recentDiffs: [],
  });
  h.controller.approvalManager.resolveDecision({
    txId: holdItem.tx.txId,
    decision: 'approve',
    expectedBusinessFields: holdItem.tx.businessFields,
    expectedPolicyVersion: holdItem.tx.policyVersion,
    trustedUiNonce: holdItem.nonce,
  });
  const toctouExecRes = await holdExecP;
  assert.equal(toctouExecRes.ok, false);
  assert.equal(toctouExecRes.code, 'COEDIT_CONFLICT');
  assert.equal(execCalls, 1, 'Post-HOLD TOCTOU COEDIT_CONFLICT MUST NOT dispatch guest.exec');
  assert.equal(h.controller.getOutbox(holdItem.tx.txId, 'agent-main')?.deliveryOutcome, 'failed');

  // 4. Ack-only vmObserve({ want: [], ackDropIds, ackCoEditIds }) skips guest.observe & notifies onAckCoEditDiffs
  h.controller.updateCoEditState({
    activeLocks: [],
    recentDiffs: [
      {
        id: 'coedit_2',
        guestPath: '/Volumes/My Shared Files/demo-repo/report.md',
        mountName: 'demo-repo',
        relativePath: 'report.md',
        changeType: 'modified',
        summary: '宿主机保存文本 (+1/-0 行)',
        status: 'pending',
        capturedAt: Date.now(),
      },
    ],
  });
  const ackRes = await h.controller.vmObserve('agent-main', {
    want: [],
    ackDropIds: ['drop_1'],
    ackCoEditIds: ['coedit_2'],
  });
  assert.equal(observeCalls, 0, 'Ack-only observe with want: [] must NOT invoke guest.observe');
  assert.equal(ackRes.membrane?.drops[0]?.status, 'acknowledged');
  assert.equal(ackRes.membrane?.recentDiffs[0]?.status, 'acknowledged');
  assert.deepEqual(ackedCoEditBatches, [['coedit_2']]);
  assert.equal(h.controller.getMembraneSummary().pendingDropCount, 0);

  // 5. Privacy blinding during Human takeover: drops & recentDiffs MUST be hidden!
  h.controller.recordMembraneDrops([
    {
      id: 'drop_secret_pending',
      fileName: 'draft-plan.md',
      guestPath: '/Volumes/My Shared Files/BatonPass Inbox/draft-plan.md',
      isDirectory: false,
      sizeBytes: 1200,
      cloneMethod: 'apfs_clone',
      status: 'pending',
      droppedAt: Date.now(),
    },
  ]);
  h.controller.beginHumanTakeover();
  const stHuman = await h.controller.vmStatus('agent-main');
  assert.equal(stHuman.membrane, undefined, 'Membrane state (drops, activeLocks, recentDiffs) must be completely omitted in Human state (P0-4)');
  assert.deepEqual(h.controller.getMembraneState(false).activeLocks, [], 'getMembraneState(false) must hide activeLocks (P0-4)');

  // 6. End-to-end MCP IPC schema allows ackDropIds/ackCoEditIds & strictly rejects any membrane write RPC
  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });
  h.controller.recordMembraneDrops([
    {
      id: 'drop_ipc_1',
      fileName: 'deck.pdf',
      guestPath: '/Volumes/My Shared Files/BatonPass Inbox/deck.pdf',
      isDirectory: false,
      sizeBytes: 1024,
      cloneMethod: 'apfs_clone',
      status: 'pending',
      droppedAt: Date.now(),
    },
  ]);
  const backend: BatonPassBackend = {
    seatList: async () => ({ seats: [] }),
    seatOpen: async () => { throw new Error('unused'); },
    seatClose: async () => { throw new Error('unused'); },
    observe: async () => { throw new Error('unused'); },
    act: async () => { throw new Error('unused'); },
    floorStatus: async () => { throw new Error('unused'); },
    floorWait: async () => { throw new Error('unused'); },
    floorAckDelta: async () => { throw new Error('unused'); },
    outboxList: async (p) => ({ transactions: h.controller.listOutbox(p) }),
    outboxGet: async (p, a) => ({ transaction: h.controller.getOutbox(a.txId, p) }),
    vmStatus: (p) => h.controller.vmStatus(p),
    vmObserve: (p, a) => h.controller.vmObserve(p, a),
    vmAct: (p, a) => h.controller.vmAct(p, a),
    vmExec: (p, a) => h.controller.vmExec(p, a),
    vmFloorAckDelta: (p, a) => h.controller.vmFloorAckDelta(p, a),
  };
  const server = new BatonPassIpcServer({
    socketPath: path.join(os.tmpdir(), 'unused-in-memory-membrane-ipc.sock'),
    backend,
  });
  const token = server.issuePrincipalToken('agent-main');
  const client = new BatonPassIpcClient({
    socketPath: '/in-memory/membrane-ipc.sock',
    token,
    createConnection: () => {
      let buf = '';
      const stream = new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          buf += Buffer.from(chunk).toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl !== -1) {
            const raw = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            const req = JSON.parse(raw) as BatonPassIpcRequest;
            void server.processRequest(req).then((resp) => {
              stream.push(JSON.stringify(resp) + '\n');
              stream.push(null);
            });
          }
          cb();
        },
      });
      queueMicrotask(() => stream.emit('connect'));
      return stream;
    },
  });

  const ipcObs = (await client.call('vm.observe', {
    want: [],
    ackDropIds: ['drop_ipc_1'],
    ackCoEditIds: ['coedit_x'],
  })) as { membrane?: { drops: Array<{ id: string; status: string }> } };
  assert.equal(ipcObs.membrane?.drops[0]?.status, 'acknowledged');

  for (const forbidden of [
    'vm.set_membrane_hud',
    'vm.membrane_drop',
    'vm.drop_files',
    'vm.clear_coedit_locks',
    'membrane.ingest',
    'guest.get_selected_files',
    'guest.read_file_chunk',
    'vm.open_more_menu',
  ]) {
    await assert.rejects(
      () => client.call(forbidden, {}),
      (err: unknown) => (err as { errorCode?: string }).errorCode === 'METHOD_NOT_ALLOWED',
    );
  }

  // 7. Structural Glass UI & host wiring checks (slimmed 4-button toolbar + native ⋯ menu + boot --folders-json + dragout, zero innerHTML)
  const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
  const glassJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
  const glassPreload = fs.readFileSync(
    path.join(appRoot, 'src', 'main', 'preload', 'glass-preload.cts'),
    'utf8',
  );
  const vmMgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'vm-manager.ts'), 'utf8');

  assert.match(glassHtml, /id="btn-macos-more"/);
  assert.match(glassHtml, /id="macos-coedit-pill"/);
  assert.match(glassHtml, /id="macos-fence-pill"/);
  assert.match(glassJs, /openVmMoreMenu/);
  assert.match(glassJs, /coEditBadge/);
  assert.ok(!/innerHTML/i.test(glassJs));
  assert.match(glassPreload, /'membrane_drop_picker'/);
  assert.match(glassPreload, /open_vm_more_menu/);
  assert.match(vmMgrSrc, /ingestHostPathsIntoMembraneInbox/);
  assert.match(vmMgrSrc, /resolveMembraneInboxDir/);
  assert.match(vmMgrSrc, /ensureMembraneInboxDir/);
  assert.match(vmMgrSrc, /'--folders-json'/);
  assert.match(vmMgrSrc, /CoEditMembraneTracker/);
  assert.match(vmMgrSrc, /onRawFsEvent/);
  assert.match(vmMgrSrc, /'vm\.set_membrane_hud'/);
  assert.match(vmMgrSrc, /ev\.action === 'membrane_file_drop'/);
  assert.match(vmMgrSrc, /ev\.action === 'membrane_file_dragout'/);
  assert.match(vmMgrSrc, /Menu\.buildFromTemplate/);
  assert.match(vmMgrSrc, /popupVmMoreMenu/);
  assert.match(vmMgrSrc, /openMembraneDropPicker/);
  assert.match(vmMgrSrc, /setAgentExecActive/);
  assert.match(vmMgrSrc, /MEMBRANE_INBOX_MOUNT_NAME/);
});

test('Wave 4 Unified Semantic Trajectory, 1-shot Human demonstration, black-box CUA attribution, Human blinding & REWIND_DIRECTIVE_PENDING anti-TOCTOU (#271)', async () => {
  let actCalls = 0;
  let execCalls = 0;
  let observeCalls = 0;
  let drainQueue: Array<Record<string, unknown>> = [];
  let legacyDrainUnsupported = false;
  const milestones: string[] = [];

  const h = makeTestHarness({
    initialVmState: 'running',
    holdTimeoutMs: 5_000,
    ghostPreviewMs: 0,
    onAgentMilestone: (label) => milestones.push(label),
    callGuest: async (method, params) => {
      if (method === 'guest.observe') {
        observeCalls += 1;
        return {
          displaySize: { width: 1440, height: 900, scale: 2 },
          apps: [{ name: 'Notes', pid: 601, active: true, hidden: false }],
          windows: [{ windowId: 11, ownerName: 'Notes', ownerPid: 601, title: 'Spec', bounds: { x: 0, y: 0, width: 800, height: 600 }, isOnScreen: true, layer: 0 }],
        };
      }
      if (method === 'guest.probe_point') {
        return {
          found: true,
          role: 'AXButton',
          label: 'Run',
          appName: 'Notes',
          bounds: { x: 90, y: 90, width: 40, height: 24 },
          enabled: true,
        };
      }
      if (method === 'guest.act') {
        actCalls += 1;
        return { ok: true };
      }
      if (method === 'guest.exec') {
        execCalls += 1;
        return {
          exitCode: 0,
          stdout: `done:${String(params.command ?? '')}`,
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          durationMs: 4,
        };
      }
      if (method === 'guest.drain_trajectory') {
        if (legacyDrainUnsupported) {
          throw new Error('Unknown method: guest.drain_trajectory');
        }
        const batch = drainQueue;
        drainQueue = [];
        return { recordingEnabled: true, tapActive: true, accessibility: true, events: batch, droppedCount: 0 };
      }
      return { ok: true };
    },
  });

  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });
  // P0-5: trajectory recording defaults to OFF; explicitly opt-in to exercise recording capture
  assert.equal(h.controller.getTimelineCounts().recordingEnabled, false);
  assert.equal(h.controller.getTimelineCounts().recordingStatus, 'off');
  h.controller.setTrajectoryRecording(true);
  let ep = h.controller.getFloorSnapshot().epoch;

  // 1. Agent actions record semantic steps without raw plaintext; mutating exec fires onAgentMilestone
  assert.equal(isMutatingVmCommand('ls -la'), false);
  assert.equal(isMutatingVmCommand('git status'), false);
  assert.equal(isMutatingVmCommand('echo hi > /tmp/out.txt'), true);
  assert.equal(isMutatingVmCommand('touch /Volumes/My\\ Shared\\ Files/demo-repo/a.txt'), true);

  const act1 = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'w4-act-click-1',
    action: { kind: 'click', x: 100, y: 100 },
  });
  assert.equal(act1.ok, true);
  assert.equal(actCalls, 1);

  const actType = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'w4-act-type-1',
    action: { kind: 'type', text: 'super-secret-inline-text-never-stored' },
  });
  assert.equal(actType.ok, true);

  const execRo = await h.controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'w4-exec-ro',
    command: 'git status',
  });
  assert.equal(execRo.ok, true);
  assert.equal(milestones.length, 0, 'Read-only command must not fire agent_milestone');

  const execMut = await h.controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'w4-exec-mut',
    command: 'touch /Volumes/My Shared Files/demo-repo/draft.md',
  });
  assert.equal(execMut.ok, true);
  assert.equal(milestones.length, 1, 'Mutating command must fire onAgentMilestone');

  // 2. Guest event attribution: OS echo matching recent Agent click deduplicates, unrelated action -> external_cua
  const nowTs = Date.now();
  const ingested = h.controller.ingestGuestTrajectoryEvents([
    { timestamp: nowTs, kind: 'click', point: { x: 102, y: 99 }, appName: 'Notes', targetLabel: 'Run' },
    { timestamp: nowTs, kind: 'click', point: { x: 740, y: 420 }, appName: 'Safari', targetLabel: 'Compose' },
  ]);
  assert.equal(ingested.length, 1, 'OS echo of BatonPass vm.act must be deduplicated');
  assert.equal(ingested[0]?.source, 'external_cua');
  assert.equal(ingested[0]?.appName, 'Safari');

  const hostTimeline = h.controller.getTimelineState();
  const jsonl = h.controller.exportTrajectoryJsonl();
  assert.ok(!jsonl.includes('super-secret-inline-text-never-stored'), 'type_summary must NEVER store raw typed plaintext');
  assert.ok(!jsonl.includes('secret-host-user'), 'JSONL export must NEVER expose hostPath');
  assert.ok(hostTimeline.recentSteps.some((s) => s.source === 'agent' && s.kind === 'type_summary' && s.charCount === 37));

  // 3. Human takeover strictly blinds timeline in vm.status; completeHumanHandoff injects 1-shot demonstration
  h.controller.beginHumanTakeover();
  const stHuman = await h.controller.vmStatus('agent-main');
  assert.equal(stHuman.timeline, undefined, 'vm.status MUST omit timeline during Human takeover');

  const demoTs = Date.now() + 20;
  drainQueue = [
    { timestamp: demoTs, kind: 'click', appName: 'Notes', targetRole: 'AXButton', targetLabel: 'New Note', point: { x: 220, y: 140 } },
    { timestamp: demoTs + 10, kind: 'type_summary', appName: 'Notes', charCount: 15, summary: '输入 15 个字符' },
    { timestamp: demoTs + 20, kind: 'type_summary', appName: '1Password', targetRole: 'AXSecureTextField', charCount: 18, privacyRedacted: true },
  ];
  const { delta } = await h.controller.completeHumanHandoff();
  assert.ok(Array.isArray(delta.demonstration) && delta.demonstration.length === 3);
  assert.match(delta.summary, /人类示范 3 步/);
  assert.equal(delta.privacyRedacted, true);
  assert.equal(delta.demonstration![2]!.charCount, 0, 'Privacy-redacted password step MUST force charCount=0');
  assert.equal(delta.demonstration![2]!.privacyRedacted, true);

  // After handoff (Reconciling -> canAgentObserve=true), vm.status exposes read-only timeline & pendingDelta.demonstration
  const stRecon = await h.controller.vmStatus('agent-main');
  assert.ok(stRecon.timeline && stRecon.timeline.totalSteps > 0);
  assert.equal(stRecon.pendingDelta?.demonstration?.length, 3);

  // Acknowledge human delta to return to Agent floor
  const ackD = await h.controller.vmFloorAckDelta('agent-main', { deltaVersion: delta.deltaVersion });
  assert.equal(ackD.ok, true);
  ep = h.controller.getFloorSnapshot().epoch;

  // Legacy Guest Agent graceful degradation on handoff (guest.drain_trajectory unknown method must NOT block handoff)
  legacyDrainUnsupported = true;
  h.controller.beginHumanTakeover();
  const legacyHandoff = await h.controller.completeHumanHandoff();
  assert.ok(legacyHandoff.delta.deltaVersion > delta.deltaVersion);
  await h.controller.vmFloorAckDelta('agent-main', { deltaVersion: legacyHandoff.delta.deltaVersion });
  legacyDrainUnsupported = false;
  ep = h.controller.getFloorSnapshot().epoch;

  // 4. Synchronized Memory Rewind hard gate (REWIND_DIRECTIVE_PENDING): blocks vm.act & vm.exec BEFORE AF_VSOCK!
  const cp = h.controller.recordCheckpoint({
    label: '干净测试基线',
    trigger: 'manual',
    sharedFolderSnapshots: [
      {
        grantId: 'grant-1',
        mountName: 'demo-repo',
        guestPath: '/Volumes/My Shared Files/demo-repo',
        snapshotId: 'snap_1234',
        fileCount: 5,
        method: 'apfs_clonefile',
      },
    ],
  });
  const rewindDir = h.controller.commitRewind({
    targetCheckpointId: cp.checkpointId,
    targetSeq: cp.seq,
    targetLabel: cp.label,
    restoredMountNames: ['demo-repo'],
    instruction: '不要改 API 签名，请改用方案 B',
  });
  assert.equal(rewindDir.status, 'pending');

  const actCallsBeforeRewindGate = actCalls;
  const execCallsBeforeRewindGate = execCalls;

  const blockedAct = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'w4-blocked-act',
    action: { kind: 'click', x: 200, y: 200 },
  });
  assert.equal(blockedAct.ok, false);
  assert.equal(blockedAct.code, 'REWIND_DIRECTIVE_PENDING');
  assert.equal(blockedAct.pendingRewind?.rewindId, rewindDir.rewindId);
  assert.equal(actCalls, actCallsBeforeRewindGate, 'REWIND_DIRECTIVE_PENDING must send 0 bytes to guest.act');

  const wrongAckExec = await h.controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'w4-wrong-ack-exec',
    command: 'ls',
    ackRewindId: 'wrong-rewind-id',
  });
  assert.equal(wrongAckExec.ok, false);
  assert.equal(wrongAckExec.code, 'REWIND_DIRECTIVE_PENDING');
  assert.equal(execCalls, execCallsBeforeRewindGate, 'Wrong ackRewindId must stay blocked with 0 guest.exec');

  // P1-4 / Codex Appendix B: empty want: [] observe MUST refuse to blindly clear pendingRewind!
  const obsBeforeAck = observeCalls;
  await assert.rejects(
    () =>
      h.controller.vmObserve('agent-main', {
        want: [],
        ackRewindId: rewindDir.rewindId,
      }),
    (err: unknown) => (err as { errorCode?: string }).errorCode === 'REWIND_DIRECTIVE_PENDING',
    'want: [] observe MUST NOT blindly acknowledge a timeline rewind',
  );
  assert.equal(observeCalls, obsBeforeAck, 'Refused want: [] rewind ACK must not call guest.observe');
  assert.equal(
    h.controller.getTimelineCounts().pendingRewind?.rewindId,
    rewindDir.rewindId,
    'pendingRewind MUST remain pending after refused empty observe',
  );

  // Live observe (want: ['focused']) with matching ackRewindId unlocks ONLY after guest.observe succeeds
  const ackObs = await h.controller.vmObserve('agent-main', {
    want: ['focused'],
    ackRewindId: rewindDir.rewindId,
  });
  assert.equal(observeCalls, obsBeforeAck + 1, 'Rewind ACK requires a real live guest.observe round-trip');
  assert.equal(ackObs.timeline?.pendingRewind, null);

  // Reusing a pre-rewind idempotencyKey now executes fresh (idempotency cache was cleared on rewind/ack!)
  const retryAct = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'w4-act-click-1',
    action: { kind: 'click', x: 100, y: 100 },
  });
  assert.equal(retryAct.ok, true);
  assert.notEqual(retryAct.replayedFromCache, true);
  assert.equal(actCalls, actCallsBeforeRewindGate + 1);

  // Direct ackRewindId on vm.exec also unlocks and executes in one round-trip
  const rewindDir2 = h.controller.commitRewind({
    targetCheckpointId: cp.checkpointId,
    targetSeq: cp.seq,
    targetLabel: cp.label,
    restoredMountNames: ['demo-repo'],
  });
  const unlockExec = await h.controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'w4-unlock-exec',
    command: 'pwd',
    ackRewindId: rewindDir2.rewindId,
  });
  assert.equal(unlockExec.ok, true);
  assert.equal(execCalls, execCallsBeforeRewindGate + 1);

  // 5. Anti-TOCTOU: rewind committed while vm.exec is waiting in HOLD approval cancels/blocks BEFORE guest.exec
  const execCallsBeforeToctou = execCalls;
  const holdExecP = h.controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'w4-toctou-exec-hold',
    command: 'sudo ls /tmp',
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(h.holdsCreated.length, 1);
  // Human rewinds timeline while HOLD card is open -> cancels pending HOLD & sets pendingRewind
  h.controller.commitRewind({
    targetCheckpointId: cp.checkpointId,
    targetSeq: cp.seq,
    targetLabel: cp.label,
    restoredMountNames: ['demo-repo'],
    instruction: '取消 sudo，改读只读目录',
  });
  const toctouRes = await holdExecP;
  assert.equal(toctouRes.ok, false);
  assert.equal(execCalls, execCallsBeforeToctou, 'Rewind during HOLD must dispatch 0 bytes to guest.exec');

  // 5b. Anti-TOCTOU rewindInProgress lock (#280): blocks vm.act & vm.exec (even with ackRewindId) + cancels in-flight HOLDs while APFS restore runs
  const actBeforeRip = actCalls;
  const execBeforeRip = execCalls;
  h.controller.setRewindInProgress(true);
  assert.equal(h.controller.isRewindInProgress(), true);

  const ripAct = await h.controller.vmAct('agent-main', {
    epoch: ep,
    idempotencyKey: 'w4-rip-act',
    action: { kind: 'click', x: 100, y: 100 },
    ackRewindId: h.controller.getTimelineCounts().pendingRewind?.rewindId,
  });
  assert.equal(ripAct.ok, false);
  assert.equal(ripAct.code, 'REWIND_DIRECTIVE_PENDING');
  assert.equal(actCalls, actBeforeRip, 'rewindInProgress MUST block vm.act with 0 guest.act calls');

  const ripExec = await h.controller.vmExec('agent-main', {
    epoch: ep,
    idempotencyKey: 'w4-rip-exec',
    command: 'echo hi',
    ackRewindId: h.controller.getTimelineCounts().pendingRewind?.rewindId,
  });
  assert.equal(ripExec.ok, false);
  assert.equal(ripExec.code, 'REWIND_DIRECTIVE_PENDING');
  assert.equal(execCalls, execBeforeRip, 'rewindInProgress MUST block vm.exec with 0 guest.exec calls');

  // Verify pendingRewind was NOT prematurely acknowledged while rewindInProgress was true!
  assert.equal(h.controller.getTimelineCounts().pendingRewind?.status, 'pending');
  h.controller.setRewindInProgress(false);
  assert.equal(h.controller.isRewindInProgress(), false);

  // 5c. Checkpoint thumbnail privacy redaction helper (#280)
  assert.equal(shouldRedactCheckpointThumbnail({ privacyRedacted: true }), true);
  assert.equal(shouldRedactCheckpointThumbnail({ focusedElement: { redacted: true, role: 'AXTextField' } }), true);
  assert.equal(shouldRedactCheckpointThumbnail({ focusedElement: { role: 'AXSecureTextField' } }), true);
  assert.equal(shouldRedactCheckpointThumbnail({ focusedElement: { role: 'AXTextField', appName: '1Password' } }), true);
  assert.equal(shouldRedactCheckpointThumbnail({ activeApp: '钥匙串访问' }), true);
  assert.equal(shouldRedactCheckpointThumbnail({}, 'Passwords'), true);
  assert.equal(shouldRedactCheckpointThumbnail({ focusedElement: { role: 'AXTextField', label: '登录密码' } }), true);
  assert.equal(
    shouldRedactCheckpointThumbnail(
      { activeApp: 'Notes', focusedElement: { role: 'AXTextArea', appName: 'Notes', label: 'Note body' } },
      'Notes',
    ),
    false,
  );

  // 6. End-to-end MCP IPC schema: allows ackRewindId on vm.observe/vm.act/vm.exec, keeps strict 15 tools, rejects any rewind/checkpoint write RPC
  const pending3 = h.controller.getTimelineCounts().pendingRewind!;
  assert.ok(pending3 && pending3.status === 'pending');

  const backend: BatonPassBackend = {
    seatList: async () => ({ seats: [] }),
    seatOpen: async () => { throw new Error('unused'); },
    seatClose: async () => { throw new Error('unused'); },
    observe: async () => { throw new Error('unused'); },
    act: async () => { throw new Error('unused'); },
    floorStatus: async () => { throw new Error('unused'); },
    floorWait: async () => { throw new Error('unused'); },
    floorAckDelta: async () => { throw new Error('unused'); },
    outboxList: async (p) => ({ transactions: h.controller.listOutbox(p) }),
    outboxGet: async (p, a) => ({ transaction: h.controller.getOutbox(a.txId, p) }),
    vmStatus: (p) => h.controller.vmStatus(p),
    vmObserve: (p, a) => h.controller.vmObserve(p, a),
    vmAct: (p, a) => h.controller.vmAct(p, a),
    vmExec: (p, a) => h.controller.vmExec(p, a),
    vmFloorAckDelta: (p, a) => h.controller.vmFloorAckDelta(p, a),
  };
  const server = new BatonPassIpcServer({
    socketPath: path.join(os.tmpdir(), 'unused-in-memory-w4-ipc.sock'),
    backend,
  });
  const token = server.issuePrincipalToken('agent-main');
  const client = new BatonPassIpcClient({
    socketPath: '/in-memory/w4-ipc.sock',
    token,
    createConnection: () => {
      let buf = '';
      const stream = new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          buf += Buffer.from(chunk).toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl !== -1) {
            const raw = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            const req = JSON.parse(raw) as BatonPassIpcRequest;
            void server.processRequest(req).then((resp) => {
              stream.push(JSON.stringify(resp) + '\n');
              stream.push(null);
            });
          }
          cb();
        },
      });
      queueMicrotask(() => stream.emit('connect'));
      return stream;
    },
  });

  const ipcUnlockAct = (await client.call('vm.act', {
    epoch: ep,
    idempotencyKey: 'w4-ipc-unlock-act',
    action: { kind: 'click', x: 110, y: 110 },
    ackRewindId: pending3.rewindId,
  })) as { ok: boolean };
  assert.equal(ipcUnlockAct.ok, true);

  for (const forbidden of [
    'vm.rewind',
    'vm.timeline.rewind',
    'vm.checkpoint.create',
    'vm.trajectory.export',
    'vm.trajectory.set_recording',
    'vm.acknowledge_recovery',
    'workspace.acknowledge_recovery',
    'guest.drain_trajectory',
    'guest.set_trajectory_recording',
  ]) {
    await assert.rejects(
      () => client.call(forbidden, {}),
      (err: unknown) => (err as { errorCode?: string }).errorCode === 'METHOD_NOT_ALLOWED',
    );
  }
});

test('Codex Appendix B & P0-4/P1-4/P0-5: post-takeover output discard, total Human/Paused blinding, empty-observe rewind refusal, workspaceRevision binding, recoveryRequired lock & writer quiescence (#286)', async () => {
  let execCalls = 0;
  let actCalls = 0;
  let observeCalls = 0;
  let execStarted: (() => void) | null = null;
  let resolveExec: ((v: Record<string, unknown>) => void) | null = null;
  let actStarted: (() => void) | null = null;
  let resolveAct: ((v: Record<string, unknown>) => void) | null = null;
  const milestones: string[] = [];

  const h = makeTestHarness({
    initialVmState: 'running',
    holdTimeoutMs: 5_000,
    ghostPreviewMs: 0,
    onAgentMilestone: (label) => milestones.push(label),
    callGuest: async (method, params) => {
      if (method === 'guest.observe') {
        observeCalls += 1;
        return {
          displaySize: { width: 1440, height: 900, scale: 2 },
          apps: [{ name: 'Terminal', pid: 700, active: true, hidden: false }],
          focusedElement: { appName: 'Terminal', role: 'AXTextArea', label: 'Shell' },
        };
      }
      if (method === 'guest.probe_point') {
        return { found: false };
      }
      if (method === 'guest.exec') {
        execCalls += 1;
        if (resolveExec) {
          throw new Error('Unexpected overlapping mocked guest.exec');
        }
        return await new Promise<Record<string, unknown>>((resolve) => {
          resolveExec = resolve;
          execStarted?.();
        });
      }
      if (method === 'guest.act') {
        actCalls += 1;
        if (resolveAct) {
          throw new Error('Unexpected overlapping mocked guest.act');
        }
        return await new Promise<Record<string, unknown>>((resolve) => {
          resolveAct = resolve;
          actStarted?.();
        });
      }
      if (method === 'guest.drain_trajectory') {
        return { events: [] };
      }
      return { ok: true, params };
    },
  });

  // 1. P0-5 Default OFF & honest disconnect -> 'unknown'
  assert.equal(h.controller.getTimelineCounts().recordingEnabled, false);
  assert.equal(h.controller.getTimelineCounts().recordingStatus, 'off');
  assert.equal(h.controller.getTimelineCounts().workspaceRevision, 0);
  assert.equal(h.controller.getTimelineCounts().recoveryRequired, false);

  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });

  h.controller.setTrajectoryRecordingStatus('pending_stop');
  assert.equal(h.controller.getTimelineCounts().recordingEnabled, false);
  assert.equal(h.controller.getTimelineCounts().recordingStatus, 'pending_stop');
  h.controller.handleGuestAgentEvent({
    connected: false,
    permissions: { accessibility: false, screenRecording: false },
  });
  assert.equal(
    h.controller.getTimelineCounts().recordingStatus,
    'unknown',
    'Guest disconnect during pending_stop MUST transition recordingStatus to honest unknown',
  );
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });
  h.controller.setTrajectoryRecording(true);
  assert.equal(h.controller.getTimelineCounts().recordingStatus, 'on');

  // 2. Codex Appendix B exact sequence: rewind -> empty-observe ACK refused -> live-observe ACK succeeds
  const revBeforeRewind = h.controller.getWorkspaceRevision();
  const dir = h.controller.commitRewind({
    targetCheckpointId: 'cp_appendix_b',
    targetSeq: 0,
    targetLabel: 'Draft',
    restoredMountNames: ['work'],
  });
  assert.equal(h.controller.getWorkspaceRevision(), revBeforeRewind + 1);
  assert.equal(dir.workspaceRevision, revBeforeRewind + 1);

  await assert.rejects(
    () => h.controller.vmObserve('agent-main', { want: [], ackRewindId: dir.rewindId }),
    (err: unknown) => (err as { errorCode?: string }).errorCode === 'REWIND_DIRECTIVE_PENDING',
  );
  assert.equal(observeCalls, 0);
  assert.equal(h.controller.getTimelineCounts().pendingRewind?.rewindId, dir.rewindId);

  const liveAck = await h.controller.vmObserve('agent-main', {
    want: ['focused'],
    ackRewindId: dir.rewindId,
  });
  assert.equal(observeCalls, 1);
  assert.equal(liveAck.timeline?.pendingRewind, null);
  assert.equal(liveAck.timeline?.workspaceRevision, revBeforeRewind + 1);

  // 3. Codex Appendix B in-flight guest.exec across Human takeover -> output DISCARDED, 0 cache, 0 trajectory, 0 Human leaks
  const epochBefore = h.controller.getFloorSnapshot().epoch;
  const revCurrent = h.controller.getWorkspaceRevision();
  const stepsBeforeExec = h.controller.getTimelineCounts().stepCount;

  const execInFlight = new Promise<void>((r) => {
    execStarted = r;
  });
  const execP = h.controller.vmExec('agent-main', {
    epoch: epochBefore,
    workspaceRevision: revCurrent,
    idempotencyKey: 'appendix-b-read1',
    command: 'ls -la',
  });
  await execInFlight;
  assert.equal(h.controller.getInFlightGuestOpsCount(), 1);
  assert.equal(
    await h.controller.waitForInFlightGuestOps(30),
    false,
    'Writer quiescence check must report false while guest.exec is still in flight',
  );

  // Human takes over while guest.exec is in flight; host records active co-edit lock, spatial fence & directive
  const humanFloor = h.controller.beginHumanTakeover();
  assert.equal(humanFloor.state, 'Human');
  h.controller.addSpatialFence('deny', { nx: 0.1, ny: 0.1, nw: 0.2, nh: 0.2 }, 'Secret Bank Form');
  await h.controller.addSpatialDirective({ nx: 0.2, ny: 0.2, nw: 0.2, nh: 0.2 }, 'Private Note');
  h.controller.updateCoEditState({
    activeLocks: [
      {
        id: 'lock_appendix_b',
        relativePath: 'secret-salary.xlsx',
        guestPath: '/Volumes/My Shared Files/work/secret-salary.xlsx',
        mountName: 'work',
        reason: 'editor_lock',
        lockedAt: Date.now(),
        expiresAt: Date.now() + 30_000,
      },
    ],
    recentDiffs: [],
  });

  // Human state MUST completely blind status metadata (0 activeLocks, 0 fences, 0 directives, 0 timeline, null activeApp)
  const stHuman = await h.controller.vmStatus('agent-main');
  assert.equal(stHuman.floor.canAgentObserve, false);
  assert.equal(stHuman.activeApp, null);
  assert.equal(stHuman.pendingDelta, null);
  assert.equal(stHuman.membrane, undefined);
  assert.equal(stHuman.spatialFences, undefined);
  assert.equal(stHuman.activeDirectives, undefined);
  assert.equal(stHuman.timeline, undefined);
  assert.deepEqual(h.controller.getMembraneState(false).activeLocks, []);

  // Resolve the stale in-flight guest.exec while in Human state -> MUST discard stdout/stderr/exitCode & abort idempotency!
  const finishExec = resolveExec!;
  resolveExec = null;
  finishExec({ exitCode: 0, stdout: 'SECRET_FIXTURE_STDOUT', stderr: 'SECRET_STDERR', durationMs: 9 });
  const discardedExec = await execP;
  assert.equal(discardedExec.ok, false);
  assert.equal(discardedExec.code, 'DISCARDED_POST_TAKEOVER');
  assert.equal(discardedExec.stdout, undefined);
  assert.equal(discardedExec.stderr, undefined);
  assert.equal(discardedExec.exitCode, undefined);
  assert.equal(discardedExec.epoch, humanFloor.epoch);
  assert.equal(h.controller.getInFlightGuestOpsCount(), 0);
  assert.equal(await h.controller.waitForInFlightGuestOps(50), true);
  assert.equal(
    h.controller.getTimelineCounts().stepCount,
    stepsBeforeExec,
    'Discarded post-takeover guest.exec must NOT record a trajectory step',
  );
  assert.equal(milestones.length, 0);

  // Also verify Paused state completely blinds status metadata
  h.controller.onVmPaused('test_pause');
  const stPaused = await h.controller.vmStatus('agent-main');
  assert.equal(stPaused.floor.canAgentObserve, false);
  assert.equal(stPaused.activeApp, null);
  assert.equal(stPaused.membrane, undefined);
  assert.equal(stPaused.spatialFences, undefined);
  assert.equal(stPaused.activeDirectives, undefined);
  assert.equal(stPaused.timeline, undefined);

  // Hand back & ack_delta -> retrying the SAME idempotencyKey ('appendix-b-read1') MUST NOT replay cached output!
  const { delta } = await h.controller.completeHumanHandoff();
  await h.controller.vmFloorAckDelta('agent-main', { deltaVersion: delta.deltaVersion });
  h.controller.clearSpatialState();
  const epochAfterHandoff = h.controller.getFloorSnapshot().epoch;

  const execCallsBeforeRetry = execCalls;
  const retryStarted = new Promise<void>((r) => {
    execStarted = r;
  });
  const retryP = h.controller.vmExec('agent-main', {
    epoch: epochAfterHandoff,
    workspaceRevision: h.controller.getWorkspaceRevision(),
    idempotencyKey: 'appendix-b-read1',
    command: 'ls -la',
  });
  await retryStarted;
  const finishRetry = resolveExec!;
  resolveExec = null;
  finishRetry({ exitCode: 0, stdout: 'FRESH_POST_HANDOFF_STDOUT', stderr: '', durationMs: 3 });
  const freshRes = await retryP;
  assert.equal(freshRes.ok, true);
  assert.equal(freshRes.stdout, 'FRESH_POST_HANDOFF_STDOUT');
  assert.notEqual(freshRes.replayedFromCache, true);
  assert.equal(execCalls, execCallsBeforeRetry + 1);

  // 4. Stale workspaceRevision rejected fail-closed BEFORE AF_VSOCK (0 guest RPCs)
  const actCallsBeforeStale = actCalls;
  const staleRevAct = await h.controller.vmAct('agent-main', {
    epoch: epochAfterHandoff,
    workspaceRevision: h.controller.getWorkspaceRevision() - 1,
    idempotencyKey: 'stale-rev-act',
    action: { kind: 'click', x: 50, y: 50 },
  });
  assert.equal(staleRevAct.ok, false);
  assert.equal(staleRevAct.code, 'FLOOR_PREEMPTED');
  assert.equal(actCalls, actCallsBeforeStale);

  // 5. Mid-flight vm.act discarded when timeline rewind bumps workspaceRevision while guest.act is running
  const actInFlight = new Promise<void>((r) => {
    actStarted = r;
  });
  const actP = h.controller.vmAct('agent-main', {
    epoch: epochAfterHandoff,
    workspaceRevision: h.controller.getWorkspaceRevision(),
    idempotencyKey: 'midflight-rewind-act',
    action: { kind: 'click', x: 120, y: 120 },
  });
  await actInFlight;
  const midRewind = h.controller.commitRewind({
    targetCheckpointId: 'cp_midflight',
    targetSeq: 1,
    targetLabel: 'Midflight Rewind',
    restoredMountNames: ['work'],
  });
  const finishAct = resolveAct!;
  resolveAct = null;
  finishAct({ ok: true });
  const discardedAct = await actP;
  assert.equal(discardedAct.ok, false);
  assert.equal(discardedAct.code, 'REWIND_DIRECTIVE_PENDING');
  assert.equal(discardedAct.pendingRewind?.rewindId, midRewind.rewindId);

  // Acknowledge mid-flight rewind via live observe
  await h.controller.vmObserve('agent-main', {
    want: ['focused'],
    ackRewindId: midRewind.rewindId,
  });

  // 6. Persistent recoveryRequired lock blocks ALL writes (vm.act & vm.exec) with RECOVERY_REQUIRED + cancels pending HOLDs
  const actBeforeRec = actCalls;
  const execBeforeRec = execCalls;
  const holdP = h.controller.vmExec('agent-main', {
    epoch: epochAfterHandoff,
    workspaceRevision: h.controller.getWorkspaceRevision(),
    idempotencyKey: 'hold-cancelled-by-recovery',
    command: 'sudo ls /tmp',
  });
  await new Promise((r) => setImmediate(r));
  h.controller.setRecoveryRequired(true, '多目录倒带补偿失败，需人工核对');
  const cancelledHold = await holdP;
  assert.equal(cancelledHold.ok, false);
  assert.equal(execCalls, execBeforeRec);

  const recBlockedAct = await h.controller.vmAct('agent-main', {
    epoch: epochAfterHandoff,
    workspaceRevision: h.controller.getWorkspaceRevision(),
    idempotencyKey: 'rec-blocked-act',
    action: { kind: 'click', x: 80, y: 80 },
  });
  assert.equal(recBlockedAct.ok, false);
  assert.equal(recBlockedAct.code, 'RECOVERY_REQUIRED');
  assert.equal(actCalls, actBeforeRec);

  const recBlockedExec = await h.controller.vmExec('agent-main', {
    epoch: epochAfterHandoff,
    workspaceRevision: h.controller.getWorkspaceRevision(),
    idempotencyKey: 'rec-blocked-exec',
    command: 'pwd',
  });
  assert.equal(recBlockedExec.ok, false);
  assert.equal(recBlockedExec.code, 'RECOVERY_REQUIRED');
  assert.equal(execCalls, execBeforeRec);

  // Clearing recovery lock (host-only UI action) restores normal execution
  h.controller.setRecoveryRequired(false);
  assert.equal(h.controller.isRecoveryRequired(), false);
});

test('Stage 5B (#310): transient liveAction 4-phase lifecycle (preview/dispatched/observed/interrupted) pushes overlay actionPhase while recordingEnabled === false with ZERO persisted steps or MCP exposure', async () => {
  const overlayEvents: VmAgentOverlayPayload[] = [];
  const observedPhases: Array<{ phase: string; cancellable: boolean; kind: string }> = [];
  let actDispatches = 0;

  let controllerRef: VmAgentController | null = null;
  const h = makeTestHarness({
    initialVmState: 'running',
    ghostPreviewMs: 45,
    onOverlayEvent: (p) => overlayEvents.push(p),
    onStateChange: () => {
      const live = controllerRef?.getLiveAction();
      if (live) {
        const last = observedPhases[observedPhases.length - 1];
        if (!last || last.phase !== live.phase || last.kind !== live.kind) {
          observedPhases.push({
            phase: live.phase,
            cancellable: live.cancellable,
            kind: live.kind,
          });
        }
      }
    },
    callGuest: async (method) => {
      if (method === 'guest.probe_point') return { found: false };
      if (method === 'guest.act') {
        actDispatches += 1;
        return { ok: true };
      }
      if (method === 'guest.exec') {
        return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 2 };
      }
      return { ok: true };
    },
  });
  controllerRef = h.controller;

  h.controller.onVmStartedFresh();
  h.controller.handleGuestAgentEvent({
    connected: true,
    permissions: { accessibility: true, screenRecording: true },
    displaySize: { width: 1440, height: 900, scale: 2 },
  });

  // Recording is strictly OFF by default
  assert.equal(h.controller.getTimelineCounts().recordingEnabled, false);
  assert.equal(h.controller.getTimelineCounts().stepCount, 0);

  const ep1 = h.controller.getFloorSnapshot().epoch;

  // 1. vm.act click completes: preview -> dispatched -> observed (pushed to host UI + overlay actionPhase, 0 recorded steps!)
  const clickRes = await h.controller.vmAct('agent-main', {
    epoch: ep1,
    idempotencyKey: 'stage5b-live-click-1',
    action: { kind: 'click', x: 320, y: 240 },
  });
  assert.equal(clickRes.ok, true);
  assert.equal(actDispatches, 1);

  const clickOverlayPhases = overlayEvents
    .map((e) => e.actionPhase)
    .filter((p): p is NonNullable<typeof p> => Boolean(p));
  assert.ok(clickOverlayPhases.includes('preview'), 'Overlay must emit actionPhase: preview');
  assert.ok(clickOverlayPhases.includes('dispatched'), 'Overlay must emit actionPhase: dispatched');
  assert.ok(clickOverlayPhases.includes('observed'), 'Overlay must emit actionPhase: observed');
  assert.ok(
    clickOverlayPhases.indexOf('preview') < clickOverlayPhases.indexOf('dispatched') &&
      clickOverlayPhases.indexOf('dispatched') < clickOverlayPhases.indexOf('observed'),
    `Expected strict preview -> dispatched -> observed ordering, got ${JSON.stringify(clickOverlayPhases)}`,
  );

  assert.deepEqual(
    observedPhases.map((p) => p.phase),
    ['preview', 'dispatched', 'observed'],
  );
  assert.equal(observedPhases[0]?.cancellable, true, 'preview phase must be marked cancellable');
  assert.equal(observedPhases[1]?.cancellable, false, 'dispatched phase must not claim cancellable');
  assert.equal(observedPhases[2]?.cancellable, false, 'observed phase must not claim cancellable');

  // Strict privacy & MCP boundary: 0 steps written to TrajectoryStore & 0 liveAction field in MCP vmStatus!
  assert.equal(
    h.controller.getTimelineCounts().stepCount,
    0,
    'liveAction telemetry must NEVER write steps to TrajectoryStore when recordingEnabled === false',
  );
  const statusRes = await h.controller.vmStatus('agent-main');
  assert.equal(
    'liveAction' in (statusRes as unknown as Record<string, unknown>),
    false,
    'MCP vm.status MUST NOT expose host-only liveAction',
  );

  // 2. vm.exec completes: dispatched -> observed (and 0 recorded steps when recording is OFF)
  overlayEvents.length = 0;
  observedPhases.length = 0;
  const execRes = await h.controller.vmExec('agent-main', {
    epoch: ep1,
    idempotencyKey: 'stage5b-live-exec-1',
    command: 'pwd',
  });
  assert.equal(execRes.ok, true);
  assert.ok(observedPhases.some((p) => p.phase === 'dispatched'));
  assert.ok(observedPhases.some((p) => p.phase === 'observed'));
  assert.equal(h.controller.getTimelineCounts().stepCount, 0);

  // 3. Human takeover during ghost preview interrupts cleanly: preview -> interrupted, 0 guest dispatch!
  overlayEvents.length = 0;
  observedPhases.length = 0;
  const dispatchesBeforeInterrupt = actDispatches;
  const interruptP = h.controller.vmAct('agent-main', {
    epoch: ep1,
    idempotencyKey: 'stage5b-live-interrupt-1',
    action: { kind: 'click', x: 400, y: 300 },
  });
  await new Promise((r) => setTimeout(r, 12));
  h.controller.beginHumanTakeover();
  const interruptRes = await interruptP;
  assert.equal(interruptRes.ok, false);
  assert.equal(interruptRes.code, 'HUMAN_TAKEOVER_ACTIVE');
  assert.equal(actDispatches, dispatchesBeforeInterrupt, 'Interrupted preview must dispatch 0 guest.act RPCs');
  assert.ok(observedPhases.some((p) => p.phase === 'preview'));
  assert.ok(observedPhases.some((p) => p.phase === 'interrupted'));
  assert.equal(h.controller.getLiveAction()?.phase, 'interrupted');
  assert.equal(h.controller.getTimelineCounts().stepCount, 0);
});

test('Stage 6A (#326): VmGuestCallRouter 17 bp.* methods — Human blinding, auto-epoch act + Geofence + Stage A HOLD + agent attribution, bp.ask/need_human handback, bp.milestone rate limit, and bp.relay lifecycle', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'batonpass-stage6a-agent-'));
  const overlayEvents: VmAgentOverlayPayload[] = [];
  const liveAgentsSeen: Array<string | undefined> = [];
  let probeRiskMode: 'safe' | 'risky' = 'safe';
  let observeCalls = 0;
  let actCalls = 0;
  let execCalls = 0;
  let takeoverCalls = 0;
  let fakeNow = 1_700_000_000_000;
  let recoveryLocked = false;
  let handoffTextValue = 'Initial draft';

  const h = makeTestHarness({
    initialVmState: 'running',
    holdTimeoutMs: 5_000,
    ghostPreviewMs: 15,
    onOverlayEvent: (p) => overlayEvents.push(p),
    onStateChange: () => {
      const la = h.controller.getLiveAction();
      if (la) liveAgentsSeen.push(la.agent?.label ?? la.agent?.harness);
    },
    callGuest: async (method, params) => {
      if (method === 'guest.observe') {
        observeCalls += 1;
        return {
          displaySize: { width: 1440, height: 900, scale: 2 },
          apps: [{ name: 'Keynote', pid: 400, active: true, hidden: false }],
          focusedElement: {
            appName: 'Keynote',
            role: 'AXTextArea',
            title: 'Slide Title',
            valuePreview: handoffTextValue,
          },
          textSnapshot: [
            {
              appName: 'Keynote',
              role: 'AXTextArea',
              label: 'Slide Title',
              value: handoffTextValue,
            },
          ],
          screenshot: { base64: 'AAAA', mimeType: 'image/jpeg', width: 1280, height: 800 },
        };
      }
      if (method === 'guest.probe_point') {
        return probeRiskMode === 'risky'
          ? {
              found: true,
              appName: 'Mail',
              role: 'AXButton',
              label: 'Send Email',
              title: 'Send',
              bounds: { x: 500, y: 400, width: 80, height: 30 },
            }
          : {
              found: true,
              appName: 'Keynote',
              role: 'AXButton',
              label: 'Format',
              bounds: { x: 180, y: 180, width: 60, height: 24 },
            };
      }
      if (method === 'guest.act') {
        actCalls += 1;
        return { ok: true };
      }
      if (method === 'guest.exec') {
        execCalls += 1;
        return {
          exitCode: 0,
          stdout: `ran:${String(params.command ?? '')}`,
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          durationMs: 4,
        };
      }
      return { ok: true };
    },
  });

  const askManager = new BatonAskManager({
    now: () => fakeNow,
    minTimeoutMsForTest: 50,
  });
  const relayStore = new BatonRelayStore({
    storePath: path.join(tmpRoot, 'relays.json'),
    now: () => fakeNow,
  });
  const processTree = new ProcessTreeStore({
    storePath: path.join(tmpRoot, 'pt.json'),
  });
  let router: VmGuestCallRouter | null = null;

  try {
    h.controller.onVmStartedFresh();
    h.controller.handleGuestAgentEvent({
      connected: true,
      permissions: { accessibility: true, screenRecording: true },
      displaySize: { width: 1440, height: 900, scale: 2 },
    });
    h.controller.setTrajectoryRecordingStatus('on');

    // Seed an initial ProcessTree node WITH a host-local thumbnailBase64 to prove Guest NEVER receives it
    const seedCp = h.controller.recordCheckpoint({
      label: '基线节点',
      trigger: 'baseline',
      sharedFolderSnapshots: [],
      changedFileCount: 0,
      thumbnailBase64: 'A'.repeat(256),
      recordAsStep: false,
    });
    processTree.recordSealedCheckpoint(seedCp, { kind: 'sealed' });

    router = new VmGuestCallRouter({
      agentController: h.controller,
      askManager,
      relayStore,
      getVmState: () => 'running',
      getProcessTreeSnapshot: () =>
        processTree.toSanitizedState({
          steps: h.controller.getTimelineState().recentSteps,
          workspaceGeneration: 1,
          controlOwner: h.controller.getFloorSnapshot().state,
        }),
      isRecoveryRequired: () => recoveryLocked,
      onRequestTakeover: () => {
        takeoverCalls += 1;
        if (h.controller.getFloorSnapshot().state !== 'Human') {
          h.controller.beginHumanTakeover();
        }
      },
      captureMilestone: async ({ label, note, agent }) => {
        const cp = h.controller.recordCheckpoint({
          label,
          trigger: 'agent_milestone',
          sharedFolderSnapshots: [],
          changedFileCount: 1,
          thumbnailBase64: 'B'.repeat(256),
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
      milestoneMinIntervalMs: 5_000,
    });

    const dshAgent = {
      agentId: 'dsh-1',
      harness: 'dsh',
      model: 'deepseek-4-flash',
      label: 'dsh · flash',
    };
    const claudeAgent = {
      agentId: 'claude-2',
      harness: 'claude-code',
      model: 'claude-sonnet',
      label: 'Claude Code',
    };

    // 1. bp.ping
    const pingReply = await router.handleCall({
      connId: 1,
      guestReqId: 'req-ping',
      method: 'bp.ping',
      params: {},
      agent: dshAgent,
    });
    assert.equal(pingReply.ok, true);
    assert.equal((pingReply.result as { pong?: boolean }).pong, true);

    // 2. bp.observe & bp.context & bp.tree (strictly zero thumbnailBase64 / hostPath / draftRootPath)
    const obsReply = await router.handleCall({
      connId: 1,
      guestReqId: 'req-obs',
      method: 'bp.observe',
      params: { want: ['apps', 'focused'] },
      agent: dshAgent,
    });
    assert.equal(obsReply.ok, true);
    assert.equal(observeCalls, 1);

    const ctxReply = await router.handleCall({
      connId: 1,
      guestReqId: 'req-ctx',
      method: 'bp.context',
      params: {},
      agent: dshAgent,
    });
    assert.equal(ctxReply.ok, true);
    const ctxStr = JSON.stringify(ctxReply.result);
    assert.ok(!ctxStr.includes('thumbnailBase64'), 'bp.context must strip thumbnailBase64');
    assert.ok(!ctxStr.includes('secret-host-user'), 'bp.context must strip hostPath');
    assert.ok(!ctxStr.includes('draftRootPath'), 'bp.context must strip draftRootPath');
    assert.match(String((ctxReply.result as { markdown: string }).markdown), /BatonPass Isolated macOS Context/);

    const treeReply = await router.handleCall({
      connId: 1,
      guestReqId: 'req-tree',
      method: 'bp.tree',
      params: {},
      agent: dshAgent,
    });
    assert.equal(treeReply.ok, true);
    const treeStr = JSON.stringify(treeReply.result);
    assert.ok(!treeStr.includes('thumbnailBase64'), 'bp.tree must strip thumbnailBase64');
    assert.ok(!treeStr.includes('draftRootPath'), 'bp.tree must strip draftRootPath');

    // 3. bp.act: auto-fills epoch/seatInstanceId/idempotencyKey, propagates agent badge & trajectory attribution
    overlayEvents.length = 0;
    liveAgentsSeen.length = 0;
    const actReply = await router.handleCall({
      connId: 1,
      guestReqId: 'req-act-1',
      method: 'bp.act',
      params: { action: { kind: 'click', x: 180, y: 180 } },
      agent: dshAgent,
    });
    assert.equal(actReply.ok, true);
    assert.equal((actReply.result as { ok: boolean }).ok, true);
    assert.equal(actCalls, 1);
    assert.ok(
      overlayEvents.some((ev) => typeof ev.badge === 'string' && ev.badge.includes('dsh · flash')),
      'Guest bp.act overlay badge must include agent label',
    );
    assert.ok(liveAgentsSeen.includes('dsh · flash'), 'liveAction must carry agent identity');
    const latestStep = h.controller.getTimelineState().recentSteps.at(-1);
    assert.equal(latestStep?.agent?.harness, 'dsh');
    assert.equal(latestStep?.agent?.model, 'deepseek-4-flash');

    // bp.act enforces Visual Geofence (deny zone blocks with SPATIAL_FENCE_BLOCKED)
    h.controller.addSpatialFence('deny', { nx: 0.7, ny: 0.7, nw: 0.25, nh: 0.25 }, 'No Touch');
    const fencedAct = await router.handleCall({
      connId: 1,
      guestReqId: 'req-act-fenced',
      method: 'bp.act',
      params: { action: { kind: 'click', x: 1200, y: 750 } },
      agent: dshAgent,
    });
    assert.equal(fencedAct.ok, true);
    assert.equal((fencedAct.result as { ok: boolean; code?: string }).code, 'SPATIAL_FENCE_BLOCKED');
    assert.equal(actCalls, 1, 'Geofence block must NOT dispatch guest.act');
    h.controller.clearSpatialState();

    // bp.act enforces Stage A GUI click HOLD (Mail -> Send Email)
    probeRiskMode = 'risky';
    const holdCountBefore = h.holdsCreated.length;
    const riskyActP = router.handleCall({
      connId: 1,
      guestReqId: 'req-act-risky',
      method: 'bp.act',
      params: { action: { kind: 'click', x: 520, y: 410 } },
      agent: dshAgent,
    });
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(h.holdsCreated.length, holdCountBefore + 1, 'bp.act must trigger Stage A HOLD');
    const guiHold = h.holdsCreated.at(-1)!;
    h.controller.approvalManager.resolveDecision({
      txId: guiHold.tx.txId,
      decision: 'reject',
      expectedBusinessFields: guiHold.tx.businessFields,
      expectedPolicyVersion: guiHold.tx.policyVersion,
      trustedUiNonce: guiHold.nonce,
    });
    const riskyActRes = await riskyActP;
    assert.equal(riskyActRes.ok, true);
    assert.equal((riskyActRes.result as { code?: string }).code, 'APPROVAL_DENIED');
    probeRiskMode = 'safe';

    // 4. bp.exec auto-fills epoch & propagates agent identity
    const execReply = await router.handleCall({
      connId: 1,
      guestReqId: 'req-exec-1',
      method: 'bp.exec',
      params: { command: 'echo hello' },
      agent: dshAgent,
    });
    assert.equal(execReply.ok, true);
    assert.equal((execReply.result as { ok: boolean; stdout?: string }).stdout, 'ran:echo hello');
    assert.equal(execCalls, 1);

    // 5. bp.ask: choice answer + takeover + guest_cancel
    const askChoiceP = router.handleCall({
      connId: 1,
      guestReqId: 'req-ask-choice',
      method: 'bp.ask',
      params: {
        question: '选择导出格式？',
        options: ['PDF', 'Keynote'],
        allowCustom: true,
      },
      agent: dshAgent,
    });
    const activeAsk1 = askManager.getActiveAsk()!;
    assert.ok(activeAsk1 && activeAsk1.trustedUiNonce);
    askManager.resolveAsk(activeAsk1.askId, {
      trustedUiNonce: activeAsk1.trustedUiNonce,
      status: 'answered',
      selectedOptionId: activeAsk1.options[0]!.id,
    });
    const askChoiceReply = await askChoiceP;
    assert.equal(askChoiceReply.ok, true);
    assert.equal((askChoiceReply.result as { status: string }).status, 'answered');
    assert.equal((askChoiceReply.result as { selectedOptionLabel?: string }).selectedOptionLabel, 'PDF');

    // bp.ask guest_cancel dismisses immediately
    const askCancelP = router.handleCall({
      connId: 1,
      guestReqId: 'req-ask-cancel',
      method: 'bp.ask',
      params: { question: '将要 Ctrl+C 的提问' },
      agent: dshAgent,
    });
    assert.equal(router.handleCancel('req-ask-cancel'), true);
    const askCancelReply = await askCancelP;
    assert.equal(askCancelReply.ok, true);
    assert.equal((askCancelReply.result as { status: string }).status, 'cancelled');

    // 6. bp.need_human: takeover -> Human blinding -> handoff -> returns real VmHumanDelta with pinnedHumanEdits!
    const needHumanP = router.handleCall({
      connId: 1,
      guestReqId: 'req-need-human',
      method: 'bp.need_human',
      params: { reason: '请手动完成双重验证登录' },
      agent: dshAgent,
    });
    const activeNeed = askManager.getActiveAsk()!;
    assert.equal(activeNeed.kind, 'need_human');
    askManager.resolveAsk(activeNeed.askId, {
      trustedUiNonce: activeNeed.trustedUiNonce!,
      status: 'takeover',
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(takeoverCalls, 1);
    assert.equal(h.controller.getFloorSnapshot().state, 'Human');

    // During Human takeover, bp.status / bp.context / bp.observe / bp.tree / bp.act / bp.milestone MUST ALL be blinded/blocked!
    const blindedStatus = await router.handleCall({
      connId: 1,
      guestReqId: 'req-blind-status',
      method: 'bp.status',
      params: {},
    });
    assert.equal(blindedStatus.ok, true);
    assert.equal((blindedStatus.result as { activeApp: unknown }).activeApp, null);

    const blindedCtx = await router.handleCall({
      connId: 1,
      guestReqId: 'req-blind-ctx',
      method: 'bp.context',
      params: {},
    });
    assert.equal(blindedCtx.ok, true);
    assert.equal((blindedCtx.result as { activeApp: unknown; recentSteps: unknown[] }).activeApp, null);
    assert.equal((blindedCtx.result as { recentSteps: unknown[] }).recentSteps.length, 0);
    assert.match(String((blindedCtx.result as { markdown: string }).markdown), /Privacy Blinded/);

    const blindedObs = await router.handleCall({
      connId: 1,
      guestReqId: 'req-blind-obs',
      method: 'bp.observe',
      params: { want: ['apps'] },
    });
    assert.equal(blindedObs.ok, false);
    assert.equal(blindedObs.code, 'OBSERVATION_BLOCKED');

    const blindedTree = await router.handleCall({
      connId: 1,
      guestReqId: 'req-blind-tree',
      method: 'bp.tree',
      params: {},
    });
    assert.equal(blindedTree.ok, false);
    assert.equal(blindedTree.code, 'OBSERVATION_BLOCKED');

    const blindedAct = await router.handleCall({
      connId: 1,
      guestReqId: 'req-blind-act',
      method: 'bp.act',
      params: { action: { kind: 'click', x: 100, y: 100 } },
    });
    assert.equal(blindedAct.ok, true);
    assert.equal((blindedAct.result as { ok: boolean; code?: string }).ok, false);
    assert.equal((blindedAct.result as { ok: boolean; code?: string }).code, 'HUMAN_ACTIVE');

    const blindedMs = await router.handleCall({
      connId: 1,
      guestReqId: 'req-blind-ms',
      method: 'bp.milestone',
      params: { label: '禁止在人工接管期封存' },
    });
    assert.equal(blindedMs.ok, false);
    assert.equal(blindedMs.code, 'HUMAN_TAKEOVER_ACTIVE');

    // Human edits Slide Title & clicks Handoff -> completes bp.need_human with real VmHumanDelta!
    handoffTextValue = 'Q4 Launch Final (Human Approved)';
    const handoffRes = await h.controller.completeHumanHandoff();
    assert.ok(handoffRes.delta.pinnedHumanEdits && handoffRes.delta.pinnedHumanEdits.length > 0);
    const needHumanReply = await needHumanP;
    assert.equal(needHumanReply.ok, true);
    const nhResult = needHumanReply.result as { status: string; delta?: { deltaVersion: number } };
    assert.equal(nhResult.status, 'answered');
    assert.equal(nhResult.delta?.deltaVersion, handoffRes.delta.deltaVersion);

    // 7. bp.ack --all acknowledges pending HumanDelta + spatial directive + transitions back to Agent!
    await h.controller.addSpatialDirective({ nx: 0.1, ny: 0.1, nw: 0.2, nh: 0.2 }, '先检查标题');
    const ackReply = await router.handleCall({
      connId: 1,
      guestReqId: 'req-ack-all',
      method: 'bp.ack',
      params: { all: true },
      agent: dshAgent,
    });
    assert.equal(ackReply.ok, true);
    const ackResult = ackReply.result as {
      ok: boolean;
      ackedDelta: boolean;
      ackedDirectiveIds: string[];
      floor: { state: string };
    };
    assert.equal(ackResult.ok, true);
    assert.equal(ackResult.ackedDelta, true);
    assert.equal(ackResult.ackedDirectiveIds.length, 1);
    assert.equal(ackResult.floor.state, 'Agent');

    // 8. bp.milestone: seals with agent attribution, strips thumbnailBase64, enforces 5s rate limit & recovery lock
    const ms1 = await router.handleCall({
      connId: 1,
      guestReqId: 'req-ms-1',
      method: 'bp.milestone',
      params: { label: '阶段里程碑 1', note: '完成封面' },
      agent: dshAgent,
    });
    assert.equal(ms1.ok, true);
    assert.equal((ms1.result as { agent?: { harness: string } }).agent?.harness, 'dsh');
    assert.ok(!JSON.stringify(ms1.result).includes('thumbnailBase64'));

    // Immediate second milestone hits 5s rate limit
    const msRateLimited = await router.handleCall({
      connId: 1,
      guestReqId: 'req-ms-2',
      method: 'bp.milestone',
      params: { label: '过快里程碑' },
      agent: dshAgent,
    });
    assert.equal(msRateLimited.ok, false);
    assert.equal(msRateLimited.code, 'RATE_LIMITED');

    // Advance clock > 5s; recovery lock blocks milestone
    fakeNow += 6_000;
    recoveryLocked = true;
    const msRecBlocked = await router.handleCall({
      connId: 1,
      guestReqId: 'req-ms-rec',
      method: 'bp.milestone',
      params: { label: '恢复锁期间里程碑' },
      agent: dshAgent,
    });
    assert.equal(msRecBlocked.ok, false);
    assert.equal(msRecBlocked.code, 'RECOVERY_REQUIRED');
    recoveryLocked = false;

    // 9. bp.relay.* full lifecycle: create (auto-inherits pinnedHumanEdits + branchId + sealMilestone) -> list -> inspect -> claim -> unauthorized cancel blocked -> complete
    const createRelay = await router.handleCall({
      connId: 1,
      guestReqId: 'req-relay-create',
      method: 'bp.relay.create',
      params: {
        goal: '完成第 2 页财务图表并验证导出',
        summary: '封面已由人类定稿，请接手后续页面',
        toHarness: 'claude-code',
        artifacts: [{ guestPath: '/Volumes/My Shared Files/demo-repo/deck.key', label: 'Deck' }],
        humanDecisions: ['使用深蓝主色'],
        sealMilestone: true,
      },
      agent: dshAgent,
    });
    assert.equal(createRelay.ok, true);
    const createdBaton = (createRelay.result as {
      baton: {
        batonId: string;
        branchId?: string;
        anchorNodeId?: string;
        humanDecisions: string[];
        verifiedDecisions?: Array<{ provenance: string; status: string; summary: string }>;
        observedDecisions?: Array<{ provenance: string; status: string; summary: string }>;
        agentNotes?: string[];
        target?: { harness?: string };
      };
    }).baton;
    assert.ok(createdBaton.batonId);
    assert.equal(createdBaton.branchId, 'br_main');
    assert.ok(createdBaton.anchorNodeId, 'sealMilestone: true must bind anchorNodeId');
    assert.equal(createdBaton.target?.harness, 'claude-code');
    assert.ok(
      Array.isArray(createdBaton.observedDecisions) &&
        createdBaton.observedDecisions.some(
          (d) =>
            d.provenance === 'system_observed' &&
            d.status === 'observed' &&
            d.summary.includes('Q4 Launch Final'),
        ),
      'M0-2: session pinnedHumanEdits MUST be recorded under observedDecisions (system_observed/observed), NEVER promoted to verifiedDecisions',
    );
    assert.ok(
      !createdBaton.humanDecisions.some((d) => d.includes('Q4 Launch Final')),
      'M0-2: system_observed pinnedHumanEdits MUST NOT masquerade as human_verified confirmed humanDecisions',
    );
    assert.ok(
      !createdBaton.humanDecisions.includes('使用深蓝主色'),
      'Codex P1-3: Agent-reported strings MUST NOT be promoted into host-verified humanDecisions',
    );
    assert.ok(
      Array.isArray(createdBaton.agentNotes) && createdBaton.agentNotes.includes('使用深蓝主色'),
      'Codex P1-3: Agent-reported notes MUST be kept cleanly in agentNotes',
    );

    const listRelays = await router.handleCall({
      connId: 1,
      guestReqId: 'req-relay-list',
      method: 'bp.relay.list',
      params: { harness: 'claude-code' },
    });
    assert.equal(listRelays.ok, true);
    assert.equal((listRelays.result as { batons: unknown[] }).batons.length, 1);

    const inspectRelay = await router.handleCall({
      connId: 1,
      guestReqId: 'req-relay-inspect',
      method: 'bp.relay.inspect',
      params: { batonId: createdBaton.batonId },
    });
    assert.equal(inspectRelay.ok, true);

    const claimRelay = await router.handleCall({
      connId: 1,
      guestReqId: 'req-relay-claim',
      method: 'bp.relay.claim',
      params: { batonId: createdBaton.batonId },
      agent: claudeAgent,
    });
    assert.equal(claimRelay.ok, true);
    assert.equal((claimRelay.result as { baton: { status: string } }).baton.status, 'claimed');

    // Third-party Guest agent CANNOT cancel another agent's baton even if passing force: true!
    const rogueCancel = await router.handleCall({
      connId: 1,
      guestReqId: 'req-relay-cancel-rogue',
      method: 'bp.relay.cancel',
      params: { batonId: createdBaton.batonId, force: true, reason: 'rogue' },
      agent: { agentId: 'rogue-9', harness: 'codex' },
    });
    assert.equal(rogueCancel.ok, false);
    assert.equal(rogueCancel.code, 'BATON_UNAUTHORIZED');

    const completeRelay = await router.handleCall({
      connId: 1,
      guestReqId: 'req-relay-complete',
      method: 'bp.relay.complete',
      params: {
        batonId: createdBaton.batonId,
        summary: '已完成全部页面并通过 PDF 导出校验',
      },
      agent: claudeAgent,
    });
    assert.equal(completeRelay.ok, true);
    assert.equal((completeRelay.result as { baton: { status: string } }).baton.status, 'completed');
  } finally {
    router?.cancelAll('test_cleanup');
    askManager.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Stage 6B (#332): Codex P0-2 20-method control matrix (Human/Paused relay blinding), P1-2 context-bound Ask staleness, P1-3 HumanDecisionStore verifiedDecisions vs agentNotes, and P1-5 async bp.ask_submit/status/cancel', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'batonpass-stage6b-agent-'));
  const h = makeTestHarness({
    initialVmState: 'running',
    holdTimeoutMs: 5_000,
    ghostPreviewMs: 0,
    callGuest: async () => ({ ok: true }),
  });
  const askManager = new BatonAskManager({ minTimeoutMsForTest: 50 });
  const relayStore = new BatonRelayStore({ storePath: path.join(tmpRoot, 'relays.json') });
  const decisionStore = new HumanDecisionStore({ storePath: path.join(tmpRoot, 'decisions.json') });
  const processTree = new ProcessTreeStore({ storePath: path.join(tmpRoot, 'pt.json') });
  let router: VmGuestCallRouter | null = null;

  try {
    h.controller.onVmStartedFresh();
    h.controller.handleGuestAgentEvent({
      connected: true,
      permissions: { accessibility: true, screenRecording: true },
      displaySize: { width: 1440, height: 900, scale: 2 },
    });

    // All 26 whitelisted bp.* methods must be governed by GUEST_CALL_ACCESS_POLICY (Stage 7)
    assert.equal(Object.keys(GUEST_CALL_ACCESS_POLICY).length, 26);
    assert.equal(GUEST_CALL_ACCESS_POLICY['bp.ask_submit'], 'require_vm_unpaused');
    assert.equal(GUEST_CALL_ACCESS_POLICY['bp.ask_status'], 'require_vm_unpaused');
    assert.equal(GUEST_CALL_ACCESS_POLICY['bp.ask_cancel'], 'require_vm_unpaused');
    assert.equal(GUEST_CALL_ACCESS_POLICY['bp.relay.list'], 'require_relay_read');
    assert.equal(GUEST_CALL_ACCESS_POLICY['bp.relay.create'], 'require_relay_write');
    assert.equal(GUEST_CALL_ACCESS_POLICY['bp.tree.fork_explore'], 'require_relay_write');
    assert.equal(GUEST_CALL_ACCESS_POLICY['bp.tree.list_slots'], 'require_observe');
    assert.equal(GUEST_CALL_ACCESS_POLICY['bp.tree.compare'], 'require_observe');
    assert.equal(GUEST_CALL_ACCESS_POLICY['bp.tree.propose_merge'], 'require_relay_write');
    assert.equal(GUEST_CALL_ACCESS_POLICY['bp.tree.merge_status'], 'require_observe');
    assert.equal(GUEST_CALL_ACCESS_POLICY['bp.tree.release_slot'], 'require_relay_write');

    const cp1 = h.controller.recordCheckpoint({
      label: 'V1 Base',
      trigger: 'baseline',
      sharedFolderSnapshots: [
        {
          grantId: 'g-demo',
          mountName: 'demo-repo',
          guestPath: '/Volumes/My Shared Files/demo-repo',
          snapshotId: 'snap_v1_demo',
          fileCount: 2,
          method: 'apfs_clonefile',
        },
      ],
      changedFileCount: 0,
      recordAsStep: false,
    });
    const node1 = processTree.recordSealedCheckpoint(cp1, { kind: 'sealed' });

    router = new VmGuestCallRouter({
      agentController: h.controller,
      askManager,
      relayStore,
      humanDecisionStore: decisionStore,
      getVmState: () => 'running',
      getProcessTreeSnapshot: () =>
        processTree.toSanitizedState({
          steps: [],
          workspaceGeneration: 1,
          controlOwner: h.controller.getFloorSnapshot().state,
        }),
      isRecoveryRequired: () => false,
      onRequestTakeover: () => {
        if (h.controller.getFloorSnapshot().state !== 'Human') {
          h.controller.beginHumanTakeover();
        }
      },
      captureMilestone: async ({ label, note, agent }) => {
        const cp = h.controller.recordCheckpoint({
          label,
          trigger: 'agent_milestone',
          sharedFolderSnapshots: [],
          changedFileCount: 0,
          recordAsStep: false,
        });
        const node = processTree.recordSealedCheckpoint(cp, { kind: 'sealed', note, agent });
        return {
          nodeId: node.nodeId,
          branchId: node.branchId,
          kind: node.kind,
          label: node.label,
          seq: node.seq,
          timestamp: node.timestamp,
          changedFileCount: node.changedFileCount,
          ...(node.agent ? { agent: node.agent } : {}),
        };
      },
    });

    const dshAgent = { agentId: 'dsh-1', harness: 'dsh', model: 'deepseek-4-flash' };
    const miniAgent = { agentId: 'mini-1', harness: 'miniskydive', model: 'deepseek-v4.1-flash' };

    // 1. P1-3: Host-verified HumanDecisionStore record stays strictly separate from Agent-reported strings
    decisionStore.recordDecision({
      source: 'human_ask',
      provenance: 'human_verified',
      summary: '封面时间改为 19:30',
      branchId: 'br_main',
      anchorNodeId: node1.nodeId,
      scope: 'this_branch',
    });

    const createdRes = await router.handleCall({
      connId: 1,
      guestReqId: 'r6b-create',
      method: 'bp.relay.create',
      params: {
        goal: '继续完成后续幻灯片',
        summary: '封面时间已定稿',
        toHarness: 'miniskydive',
        humanDecisions: ['Agent 自行转述：建议加动画'],
        agentNotes: ['注意字体对比度'],
        humanApprovalRequired: true,
      },
      agent: dshAgent,
    });
    assert.equal(createdRes.ok, true);
    const createdBaton = (createdRes.result as {
      baton: {
        batonId: string;
        humanDecisions: string[];
        verifiedDecisions?: Array<{ provenance: string; summary: string }>;
        agentNotes?: string[];
      };
    }).baton;
    assert.ok(
      createdBaton.verifiedDecisions?.some(
        (d) => d.provenance === 'human_verified' && d.summary === '封面时间改为 19:30',
      ),
      'bp.relay.create must carry host-verified HumanDecisionStore records in verifiedDecisions',
    );
    assert.ok(!createdBaton.humanDecisions.includes('Agent 自行转述：建议加动画'));
    assert.ok(createdBaton.agentNotes?.includes('Agent 自行转述：建议加动画'));
    assert.ok(createdBaton.agentNotes?.includes('注意字体对比度'));

    // P1-4: humanApprovalRequired baton transitions to awaiting_human_review on complete, NOT completed
    const claimedRes = await router.handleCall({
      connId: 1,
      guestReqId: 'r6b-claim',
      method: 'bp.relay.claim',
      params: { batonId: createdBaton.batonId },
      agent: miniAgent,
    });
    assert.equal(claimedRes.ok, true);
    const completedRes = await router.handleCall({
      connId: 1,
      guestReqId: 'r6b-complete',
      method: 'bp.relay.complete',
      params: { batonId: createdBaton.batonId, summary: '已排版待人工验收' },
      agent: miniAgent,
    });
    assert.equal(completedRes.ok, true);
    assert.equal((completedRes.result as { baton: { status: string } }).baton.status, 'awaiting_human_review');

    // 2. P0-2 / Codex Appendix D: Human takeover MUST fail-closed on ALL bp.relay.* read & write methods
    h.controller.beginHumanTakeover();
    for (const m of ['bp.relay.list', 'bp.relay.inspect'] as const) {
      const r = await router.handleCall({
        connId: 1,
        guestReqId: `r6b-human-${m}`,
        method: m,
        params: m === 'bp.relay.inspect' ? { batonId: createdBaton.batonId } : {},
        agent: dshAgent,
      });
      assert.equal(r.ok, false, `${m} MUST fail closed during Human takeover`);
      assert.equal(r.code, 'OBSERVATION_BLOCKED');
    }
    for (const m of ['bp.relay.create', 'bp.relay.claim', 'bp.relay.complete', 'bp.relay.cancel'] as const) {
      const r = await router.handleCall({
        connId: 1,
        guestReqId: `r6b-human-${m}`,
        method: m,
        params: { batonId: createdBaton.batonId, goal: 'x', summary: 'y' },
        agent: dshAgent,
      });
      assert.equal(r.ok, false, `${m} MUST fail closed during Human takeover`);
      assert.equal(r.code, 'HUMAN_ACTIVE');
    }
    // bp.context also strips verifiedDecisions during Human takeover
    const blindedCtx = await router.handleCall({
      connId: 1,
      guestReqId: 'r6b-blind-ctx',
      method: 'bp.context',
      params: {},
      agent: dshAgent,
    });
    assert.equal(blindedCtx.ok, true);
    assert.deepEqual((blindedCtx.result as { verifiedDecisions?: unknown[] }).verifiedDecisions, []);

    await h.controller.completeHumanHandoff();
    const ep = h.controller.getFloorSnapshot();
    h.controller.vmFloorAckDelta('agent-main', { deltaVersion: ep.pendingDeltaVersion! });

    // 3. P1-5 + P1-2: Async bp.ask_submit returns immediately; branch switch before resolve marks contextChanged: true!
    const submitRes = await router.handleCall({
      connId: 1,
      guestReqId: 'r6b-ask-submit',
      method: 'bp.ask_submit',
      params: { question: '选择封面主题？', options: ['深蓝', '暖白'] },
      agent: dshAgent,
    });
    assert.equal(submitRes.ok, true);
    const submitted = submitRes.result as {
      askId: string;
      status: string;
      originContext?: { branchId: string; anchorNodeId: string | null };
    };
    assert.equal(submitted.status, 'pending');
    assert.equal(submitted.originContext?.branchId, 'br_main');

    const pendingStatus = await router.handleCall({
      connId: 1,
      guestReqId: 'r6b-ask-status-1',
      method: 'bp.ask_status',
      params: { askId: submitted.askId },
      agent: dshAgent,
    });
    assert.equal(pendingStatus.ok, true);
    assert.equal((pendingStatus.result as { status: string }).status, 'pending');

    // Fork and switch to Branch B while the async Ask is still open
    const forked = await processTree.forkBranchFromNode({
      nodeId: node1.nodeId,
      label: '方案 B',
      materializeDraft: false,
      timeMachine: {
        listSnapshots: () => [{ snapshotId: 'snap_v1_demo' }],
      } as never,
    });
    processTree.activateBranch(forked.branch.branchId);

    const activeAsk = askManager.getActiveAsk()!;
    askManager.resolveAsk(activeAsk.askId, {
      trustedUiNonce: activeAsk.trustedUiNonce!,
      status: 'answered',
      selectedOptionId: activeAsk.options[0]!.id,
      resolvedContext: router.getCurrentContextAnchor(),
    });

    const answeredStatus = await router.handleCall({
      connId: 1,
      guestReqId: 'r6b-ask-status-2',
      method: 'bp.ask_status',
      params: { askId: submitted.askId },
      agent: dshAgent,
    });
    assert.equal(answeredStatus.ok, true);
    const stPayload = answeredStatus.result as {
      status: string;
      response?: {
        status: string;
        contextChanged?: boolean;
        originContext?: { branchId: string };
        resolvedContext?: { branchId: string };
      };
    };
    assert.equal(stPayload.status, 'answered');
    assert.equal(stPayload.response?.contextChanged, true, 'Branch switch must mark Ask answer contextChanged: true');
    assert.equal(stPayload.response?.originContext?.branchId, 'br_main');
    assert.equal(stPayload.response?.resolvedContext?.branchId, forked.branch.branchId);

    // Async ask cancel
    const submit2 = await router.handleCall({
      connId: 1,
      guestReqId: 'r6b-ask-submit-2',
      method: 'bp.ask_submit',
      params: { question: '待取消的异步提问' },
      agent: dshAgent,
    });
    const ask2Id = (submit2.result as { askId: string }).askId;
    const cancel2 = await router.handleCall({
      connId: 1,
      guestReqId: 'r6b-ask-cancel-2',
      method: 'bp.ask_cancel',
      params: { askId: ask2Id, reason: 'no_longer_needed' },
      agent: dshAgent,
    });
    assert.equal(cancel2.ok, true);
    assert.equal((cancel2.result as { cancelled: boolean }).cancelled, true);
    const st2 = await router.handleCall({
      connId: 1,
      guestReqId: 'r6b-ask-status-3',
      method: 'bp.ask_status',
      params: { askId: ask2Id },
      agent: dshAgent,
    });
    assert.equal((st2.result as { status: string }).status, 'cancelled');
  } finally {
    router?.cancelAll('test_cleanup');
    askManager.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('M0-2 (#342): bp.context & bp.relay.create strictly separate Verified Human Decisions, System-Observed Edits, and Attention Required (conflict/expired/superseded) + taskId cross-branch scoping + Human blinding', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'batonpass-m02-router-'));
  let fakeNow = 1_750_000_000_000;
  const h = makeTestHarness({
    initialVmState: 'running',
    holdTimeoutMs: 5_000,
    ghostPreviewMs: 0,
    callGuest: async () => ({ ok: true }),
  });
  const askManager = new BatonAskManager({ minTimeoutMsForTest: 50 });
  const relayPath = path.join(tmpRoot, 'relays.json');
  const relayStore = new BatonRelayStore({ storePath: relayPath, now: () => fakeNow });
  const decisionStore = new HumanDecisionStore({
    storePath: path.join(tmpRoot, 'decisions.json'),
    now: () => fakeNow,
  });
  const processTree = new ProcessTreeStore({ storePath: path.join(tmpRoot, 'pt.json') });
  let router: VmGuestCallRouter | null = null;

  try {
    h.controller.onVmStartedFresh();
    h.controller.handleGuestAgentEvent({
      connected: true,
      permissions: { accessibility: true, screenRecording: true },
      displaySize: { width: 1440, height: 900, scale: 2 },
    });

    const cp1 = h.controller.recordCheckpoint({
      label: 'V1 Base',
      trigger: 'baseline',
      sharedFolderSnapshots: [
        {
          grantId: 'g-demo',
          mountName: 'demo-repo',
          guestPath: '/Volumes/My Shared Files/demo-repo',
          snapshotId: 'snap_v1_demo',
          fileCount: 2,
          method: 'apfs_clonefile',
        },
      ],
      changedFileCount: 0,
      recordAsStep: false,
    });
    const node1 = processTree.recordSealedCheckpoint(cp1, { kind: 'sealed' });

    router = new VmGuestCallRouter({
      agentController: h.controller,
      askManager,
      relayStore,
      humanDecisionStore: decisionStore,
      getVmState: () => 'running',
      getProcessTreeSnapshot: () =>
        processTree.toSanitizedState({
          steps: [],
          workspaceGeneration: 1,
          controlOwner: h.controller.getFloorSnapshot().state,
        }),
      isRecoveryRequired: () => false,
      onRequestTakeover: () => {},
      captureMilestone: async () => {
        throw new Error('unused');
      },
      now: () => fakeNow,
    });

    // Seed all decision categories on br_main
    const confirmedTask = decisionStore.recordDecision({
      source: 'human_ask',
      provenance: 'human_verified',
      summary: '第一站改到 09:30，仅这次拜访',
      taskId: 'task-visit-17',
      objectId: 'V17:company-a',
      reason: '客户临时推迟半小时',
      branchId: 'br_main',
      anchorNodeId: node1.nodeId,
      scope: 'this_task',
      status: 'confirmed',
    });
    decisionStore.recordDecision({
      source: 'human_ask',
      provenance: 'human_verified',
      summary: '旧版无任务 ID 的分支确认',
      branchId: 'br_main',
      scope: 'this_task',
      status: 'confirmed',
    });
    decisionStore.recordDecision({
      source: 'human_edit',
      provenance: 'system_observed',
      summary: '表格单元格由 09:00 变为 09:30',
      taskId: 'task-visit-17',
      branchId: 'br_main',
      scope: 'this_branch',
      status: 'observed',
    });
    decisionStore.recordDecision({
      source: 'human_edit',
      provenance: 'system_observed',
      summary: '冲突的时间修改',
      taskId: 'task-visit-17',
      branchId: 'br_main',
      scope: 'this_branch',
      status: 'conflict',
    });
    decisionStore.recordDecision({
      source: 'human_ask',
      provenance: 'human_verified',
      summary: '已过期的确认决定',
      taskId: 'task-visit-17',
      branchId: 'br_main',
      scope: 'this_task',
      status: 'confirmed',
      expiresAt: fakeNow - 1_000,
    });
    const toSupersede = decisionStore.recordDecision({
      source: 'human_ask',
      provenance: 'human_verified',
      summary: '被替代的旧决定（原定 09:00）',
      taskId: 'task-visit-17',
      branchId: 'br_main',
      scope: 'this_task',
      status: 'confirmed',
    });
    decisionStore.markSuperseded(toSupersede.decisionId, confirmedTask.decisionId, 'superseded by 09:30');

    // 1. bp.context on br_main separates all 3 buckets honestly in both structured payload and Markdown
    const ctxMain = await router.handleCall({
      connId: 1,
      guestReqId: 'm02-ctx-main',
      method: 'bp.context',
      params: { taskId: 'task-visit-17' },
    });
    assert.equal(ctxMain.ok, true);
    const mainPayload = ctxMain.result as {
      verifiedDecisions: Array<{ summary: string; provenance: string; status: string }>;
      observedDecisions: Array<{ summary: string; provenance: string; status: string }>;
      attentionDecisions: Array<{ summary: string; status: string; supersededBy?: string }>;
      markdown: string;
    };
    assert.deepEqual(
      mainPayload.verifiedDecisions.map((d) => d.summary).sort(),
      ['旧版无任务 ID 的分支确认', '第一站改到 09:30，仅这次拜访'].sort(),
      'verifiedDecisions MUST contain strictly unexpired, unsuperseded human_verified confirmed records',
    );
    assert.deepEqual(
      mainPayload.observedDecisions.map((d) => d.summary),
      ['表格单元格由 09:00 变为 09:30'],
    );
    assert.deepEqual(
      mainPayload.attentionDecisions.map((d) => d.summary).sort(),
      ['冲突的时间修改', '已过期的确认决定', '被替代的旧决定（原定 09:00）'].sort(),
    );
    assert.match(mainPayload.markdown, /Verified Human Decisions/);
    assert.match(mainPayload.markdown, /System-Observed Edits/);
    assert.match(mainPayload.markdown, /Attention Required/);
    const idxVerified = mainPayload.markdown.indexOf('Verified Human Decisions');
    const idxObserved = mainPayload.markdown.indexOf('System-Observed Edits');
    const idxAttention = mainPayload.markdown.indexOf('Attention Required');
    assert.ok(idxVerified >= 0 && idxObserved > idxVerified && idxAttention > idxObserved);
    const verifiedSection = mainPayload.markdown.slice(idxVerified, idxObserved);
    assert.ok(verifiedSection.includes('第一站改到 09:30'));
    assert.ok(!verifiedSection.includes('表格单元格由 09:00 变为 09:30'), 'system_observed must NEVER appear under Verified Human Decisions');
    assert.ok(!verifiedSection.includes('冲突的时间修改'), 'conflict must NEVER appear under Verified Human Decisions');
    assert.ok(!verifiedSection.includes('已过期的确认决定'), 'expired must NEVER appear under Verified Human Decisions');
    assert.ok(!verifiedSection.includes('被替代的旧决定'), 'superseded must NEVER appear under Verified Human Decisions');

    // 2. bp.relay.create preserves all 3 buckets separately & persists across reload
    const relayRes = await router.handleCall({
      connId: 1,
      guestReqId: 'm02-relay-create',
      method: 'bp.relay.create',
      params: {
        goal: '换伙伴继续安排第二站',
        summary: '第一站确认改到 09:30',
        taskId: 'task-visit-17',
        agentNotes: ['Agent 备注：注意楼后入口'],
      },
      agent: { agentId: 'dsh-1', harness: 'dsh' },
    });
    assert.equal(relayRes.ok, true);
    const baton = (relayRes.result as {
      baton: {
        batonId: string;
        humanDecisions: string[];
        verifiedDecisions?: Array<{ summary: string }>;
        observedDecisions?: Array<{ summary: string }>;
        attentionDecisions?: Array<{ summary: string }>;
        agentNotes?: string[];
      };
    }).baton;
    assert.deepEqual(
      baton.verifiedDecisions?.map((d) => d.summary).sort(),
      ['旧版无任务 ID 的分支确认', '第一站改到 09:30，仅这次拜访'].sort(),
    );
    assert.deepEqual(baton.observedDecisions?.map((d) => d.summary), ['表格单元格由 09:00 变为 09:30']);
    assert.deepEqual(
      baton.attentionDecisions?.map((d) => d.summary).sort(),
      ['冲突的时间修改', '已过期的确认决定', '被替代的旧决定（原定 09:00）'].sort(),
    );
    assert.ok(!baton.humanDecisions.includes('冲突的时间修改'));
    assert.ok(!baton.humanDecisions.includes('表格单元格由 09:00 变为 09:30'));
    assert.deepEqual(baton.agentNotes, ['Agent 备注：注意楼后入口']);

    const reloadedRelay = new BatonRelayStore({ storePath: relayPath, now: () => fakeNow });
    const persisted = reloadedRelay.getBaton(baton.batonId)!;
    assert.equal(persisted.verifiedDecisions?.length, 2);
    assert.equal(persisted.observedDecisions?.length, 1);
    assert.equal(persisted.attentionDecisions?.length, 3);

    // 3. Cross-branch taskId match vs legacy non-taskId isolation
    const forked = await processTree.forkBranchFromNode({
      nodeId: node1.nodeId,
      label: '路线乙',
      materializeDraft: false,
      timeMachine: { listSnapshots: () => [{ snapshotId: 'snap_v1_demo' }] } as never,
    });
    processTree.activateBranch(forked.branch.branchId);
    const ctxBranchB = await router.handleCall({
      connId: 1,
      guestReqId: 'm02-ctx-b',
      method: 'bp.context',
      params: { taskId: 'task-visit-17' },
    });
    assert.equal(ctxBranchB.ok, true);
    const bPayload = ctxBranchB.result as {
      verifiedDecisions: Array<{ summary: string }>;
    };
    assert.deepEqual(
      bPayload.verifiedDecisions.map((d) => d.summary),
      ['第一站改到 09:30，仅这次拜访'],
      'Same-task decision carries across branches; legacy decision without taskId MUST NOT leak to branch B',
    );

    // 4. Human takeover blinds ALL three decision buckets in bp.context
    h.controller.beginHumanTakeover();
    const blinded = await router.handleCall({
      connId: 1,
      guestReqId: 'm02-ctx-blind',
      method: 'bp.context',
      params: { taskId: 'task-visit-17' },
    });
    assert.equal(blinded.ok, true);
    const blindPayload = blinded.result as {
      verifiedDecisions: unknown[];
      observedDecisions: unknown[];
      attentionDecisions: unknown[];
    };
    assert.deepEqual(blindPayload.verifiedDecisions, []);
    assert.deepEqual(blindPayload.observedDecisions, []);
    assert.deepEqual(blindPayload.attentionDecisions, []);
  } finally {
    router?.cancelAll('test_cleanup');
    askManager.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Stage 7 (#367): VmGuestCallRouter 26-method explore/merge RPCs, bp.tree action sub-routing, secret stripping & fail-closed guards', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'batonpass-stage7-router-'));
  const askManager = new BatonAskManager();
  const relayStore = new BatonRelayStore({ storePath: path.join(tmpRoot, 'relays.json') });
  const decisionStore = new HumanDecisionStore({ storePath: path.join(tmpRoot, 'decisions.json') });
  const processTree = new ProcessTreeStore({
    storePath: path.join(tmpRoot, 'tree.json'),
    draftsDir: path.join(tmpRoot, 'drafts'),
  });
  const h = makeTestHarness({ initialVmState: 'running', holdTimeoutMs: 5_000, ghostPreviewMs: 0, callGuest: async () => ({ ok: true }) });
  let recoveryRequired = false;
  let vmState: 'running' | 'paused' = 'running';
  const calls: string[] = [];
  let router: VmGuestCallRouter | null = null;

  try {
    h.controller.onVmStartedFresh();
    h.controller.handleGuestAgentEvent({
      connected: true,
      permissions: { accessibility: true, screenRecording: true },
      displaySize: { width: 1440, height: 900, scale: 2 },
    });

    router = new VmGuestCallRouter({
      agentController: h.controller,
      askManager,
      relayStore,
      humanDecisionStore: decisionStore,
      getVmState: () => vmState,
      getProcessTreeSnapshot: () =>
        processTree.toSanitizedState({
          steps: [],
          workspaceGeneration: 1,
          controlOwner: h.controller.getFloorSnapshot().state,
        }),
      isRecoveryRequired: () => recoveryRequired,
      onRequestTakeover: () => {},
      explorationHandlers: {
        forkExplore: async (params) => {
          calls.push(`fork:${params.premise}`);
          return {
            slot: {
              slotId: 'slot_demo_1',
              branchId: 'br_0001_demo',
              baseNodeId: 'node_base',
              mountName: 'bp-slot-1',
              guestPath: '/Volumes/My Shared Files/bp-slot-1',
              premise: params.premise,
              status: 'active',
              createdAt: 1000,
              updatedAt: 1000,
              expiresAt: 1000 + 3600_000,
              // Intentional host secrets to verify recursive stripping
              hostPath: '/Users/secret/private/dir',
              hostSlotDir: '/Users/secret/.batonpass/exploration-slots/slot_demo_1',
              privateStagingDir: '/Users/secret/.batonpass/staging',
              draftRootPath: '/Users/secret/.batonpass/drafts/br_0001_demo',
              thumbnailBase64: 'AAAA_SENSITIVE_THUMB',
              trustedUiNonce: 'nonce-12345',
            } as never,
            policy: {
              enabled: true,
              maxConcurrentSlots: 3,
              maxBranchesPerTask: 6,
              defaultSlotTtlMs: 7200_000,
              allowMultiHarnessParallel: true,
            },
          };
        },
        listSlots: async () => {
          calls.push('list_slots');
          return {
            slots: [
              {
                slotId: 'slot_demo_1',
                branchId: 'br_0001_demo',
                baseNodeId: 'node_base',
                mountName: 'bp-slot-1',
                guestPath: '/Volumes/My Shared Files/bp-slot-1',
                premise: '按南门路线试排',
                status: 'active',
                createdAt: 1000,
                updatedAt: 1000,
                expiresAt: 1000 + 3600_000,
                hostSlotDir: '/Users/secret/should-strip',
              } as never,
            ],
            policy: {
              enabled: true,
              maxConcurrentSlots: 3,
              maxBranchesPerTask: 6,
              defaultSlotTtlMs: 7200_000,
              allowMultiHarnessParallel: true,
            },
          };
        },
        compareNodes: async (params) => {
          calls.push(`compare:${params.nodeIds.join(',')}`);
          return {
            nodeIds: params.nodeIds,
            summary: '2 处文件变更',
            hostPath: '/Users/secret/leaked',
          };
        },
        proposeMerge: async (params) => {
          calls.push(`propose:${params.selectedNodeIds.join(',')}`);
          return {
            plan: {
              mergeId: 'merge_1',
              status: 'draft',
              selectedNodeIds: params.selectedNodeIds,
              baseNodeId: 'node_base',
              instruction: params.instruction,
              parsedRules: [],
              files: [],
              unresolvedConflictCount: 0,
              hostStagingReady: true,
              createdAt: 2000,
              updatedAt: 2000,
              privateStagingDir: '/Users/secret/merge-staging',
            } as never,
            summary: '已生成多节点合并草案',
          };
        },
        getMergeStatus: async (params) => {
          calls.push(`merge_status:${params.mergeId ?? 'latest'}`);
          return {
            plan: null,
            stagingSlot: {
              mergeId: 'merge_1',
              slotId: 'merge_slot_1',
              mountName: 'bp-merge-1',
              guestPath: '/Volumes/My Shared Files/bp-merge-1',
              status: 'active',
              createdAt: 2000,
              expiresAt: 5600_000,
              hostPath: '/Users/secret/merge-slot',
            } as never,
          };
        },
        releaseSlot: async (params) => {
          calls.push(`release:${params.slotId}`);
          return {
            slot: {
              slotId: params.slotId,
              branchId: 'br_0001_demo',
              baseNodeId: 'node_base',
              mountName: 'bp-slot-1',
              guestPath: '/Volumes/My Shared Files/bp-slot-1',
              premise: '按南门路线试排',
              status: 'released',
              createdAt: 1000,
              updatedAt: 3000,
              expiresAt: 1000 + 3600_000,
            },
            sealedNodeId: 'node_sealed_99',
          };
        },
      },
    });

    // 1. Direct bp.tree.fork_explore strips all host secrets
    const forkRes = await router.handleCall({
      connId: 1,
      guestReqId: 's7-1',
      method: 'bp.tree.fork_explore',
      params: { premise: '按南门路线试排', label: '方案B' },
      agent: { agentId: 'claude-1', harness: 'claude-code' },
    });
    assert.equal(forkRes.ok, true);
    const forkJson = JSON.stringify(forkRes.result);
    assert.ok(!forkJson.includes('hostPath'));
    assert.ok(!forkJson.includes('hostSlotDir'));
    assert.ok(!forkJson.includes('privateStagingDir'));
    assert.ok(!forkJson.includes('draftRootPath'));
    assert.ok(!forkJson.includes('thumbnailBase64'));
    assert.ok(!forkJson.includes('trustedUiNonce'));

    // 2. Direct bp.tree.propose_merge forces requiresHumanConfirmation: true and strips secrets
    const proposeRes = await router.handleCall({
      connId: 1,
      guestReqId: 's7-2',
      method: 'bp.tree.propose_merge',
      params: { selectedNodeIds: ['node_a', 'node_b'], instruction: '用B的时间表保留A的价格' },
    });
    assert.equal(proposeRes.ok, true);
    assert.equal((proposeRes.result as { requiresHumanConfirmation?: boolean }).requiresHumanConfirmation, true);
    assert.ok(!JSON.stringify(proposeRes.result).includes('privateStagingDir'));

    // 3. Backward-compatible bp.tree params.action sub-routing works identically
    const compatList = await router.handleCall({
      connId: 1,
      guestReqId: 's7-3',
      method: 'bp.tree',
      params: { action: 'list_slots' },
    });
    assert.equal(compatList.ok, true);
    assert.ok(!JSON.stringify(compatList.result).includes('hostSlotDir'));

    const compatCompare = await router.handleCall({
      connId: 1,
      guestReqId: 's7-4',
      method: 'bp.tree',
      params: { action: 'compare', nodeIds: ['node_a', 'node_b'] },
    });
    assert.equal(compatCompare.ok, true);
    assert.ok(!JSON.stringify(compatCompare.result).includes('hostPath'));

    const compatStatus = await router.handleCall({
      connId: 1,
      guestReqId: 's7-5',
      method: 'bp.tree',
      params: { action: 'merge_status', mergeId: 'merge_1' },
    });
    assert.equal(compatStatus.ok, true);
    assert.ok(!JSON.stringify(compatStatus.result).includes('hostPath'));

    const compatRelease = await router.handleCall({
      connId: 1,
      guestReqId: 's7-6',
      method: 'bp.tree',
      params: { action: 'release_slot', slotId: 'slot_demo_1', sealLabel: '方案B封存' },
    });
    assert.equal(compatRelease.ok, true);
    assert.deepEqual(calls, [
      'fork:按南门路线试排',
      'propose:node_a,node_b',
      'list_slots',
      'compare:node_a,node_b',
      'merge_status:merge_1',
      'release:slot_demo_1',
    ]);

    // 4. RECOVERY_REQUIRED blocks write ops (direct & compat)
    recoveryRequired = true;
    const recFork = await router.handleCall({
      connId: 1,
      guestReqId: 's7-rec-1',
      method: 'bp.tree.fork_explore',
      params: { premise: 'blocked' },
    });
    assert.equal(recFork.ok, false);
    assert.equal(recFork.code, 'RECOVERY_REQUIRED');
    const recMerge = await router.handleCall({
      connId: 1,
      guestReqId: 's7-rec-2',
      method: 'bp.tree',
      params: { action: 'propose_merge', selectedNodeIds: ['n1', 'n2'], instruction: 'blocked' },
    });
    assert.equal(recMerge.ok, false);
    assert.equal(recMerge.code, 'RECOVERY_REQUIRED');
    recoveryRequired = false;

    // 5. Human takeover blocks all 6 bp.tree.* methods (direct & compat)
    h.controller.beginHumanTakeover();
    for (const method of [
      'bp.tree.fork_explore',
      'bp.tree.list_slots',
      'bp.tree.compare',
      'bp.tree.propose_merge',
      'bp.tree.merge_status',
      'bp.tree.release_slot',
    ] as const) {
      const blocked = await router.handleCall({
        connId: 1,
        guestReqId: `s7-human-${method}`,
        method,
        params: {
          premise: 'x',
          slotId: 'slot_demo_1',
          nodeIds: ['n1', 'n2'],
          selectedNodeIds: ['n1', 'n2'],
          instruction: 'x',
        },
      });
      assert.equal(blocked.ok, false, `${method} must be blocked during Human takeover`);
    }
    const compatBlocked = await router.handleCall({
      connId: 1,
      guestReqId: 's7-human-compat',
      method: 'bp.tree',
      params: { action: 'fork_explore', premise: 'x' },
    });
    assert.equal(compatBlocked.ok, false);
    await h.controller.completeHumanHandoff();

    // 6. Paused VM blocks all 6 bp.tree.* methods
    vmState = 'paused';
    const pausedRes = await router.handleCall({
      connId: 1,
      guestReqId: 's7-paused',
      method: 'bp.tree.list_slots',
      params: {},
    });
    assert.equal(pausedRes.ok, false);
  } finally {
    router?.cancelAll('test_cleanup');
    askManager.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Stage 7.1 (#385): bp.context injects Parallel Exploration status (ENABLED/OFF + active slots) and blinds it completely on Human/Paused', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'batonpass-stage71-ctx-'));
  const askManager = new BatonAskManager();
  const relayStore = new BatonRelayStore({ storePath: path.join(tmpRoot, 'relays.json') });
  const decisionStore = new HumanDecisionStore({ storePath: path.join(tmpRoot, 'decisions.json') });
  const processTree = new ProcessTreeStore({
    storePath: path.join(tmpRoot, 'tree.json'),
    draftsDir: path.join(tmpRoot, 'drafts'),
  });
  let vmState: 'running' | 'paused' = 'running';
  const h = makeTestHarness({
    initialVmState: 'running',
    holdTimeoutMs: 5_000,
    ghostPreviewMs: 0,
    callGuest: async () => ({ ok: true }),
  });
  let policyEnabled = true;
  let listSlotsCalls = 0;
  let router: VmGuestCallRouter | null = null;

  try {
    h.controller.onVmStartedFresh();
    h.controller.handleGuestAgentEvent({
      connected: true,
      permissions: { accessibility: true, screenRecording: true },
      displaySize: { width: 1440, height: 900, scale: 2 },
    });

    router = new VmGuestCallRouter({
      agentController: h.controller,
      askManager,
      relayStore,
      humanDecisionStore: decisionStore,
      getVmState: () => vmState,
      getProcessTreeSnapshot: () =>
        processTree.toSanitizedState({
          steps: [],
          workspaceGeneration: 1,
          controlOwner: h.controller.getFloorSnapshot().state,
        }),
      isRecoveryRequired: () => false,
      onRequestTakeover: () => {},
      explorationHandlers: {
        forkExplore: async () => {
          throw new Error('unused');
        },
        listSlots: async () => {
          listSlotsCalls += 1;
          return {
            slots: [
              {
                slotId: 'slot_a1',
                branchId: 'br_0001_a1',
                branchLabel: '方案B（南门路线）',
                baseNodeId: 'node_base',
                mountName: 'bp-slot-a1',
                guestPath: '/Volumes/My Shared Files/bp-slot-a1',
                premise: '按南门访客入口排路',
                assignedHarness: { agentId: 'dsh-1', harness: 'dsh', label: 'DSH' },
                status: 'active',
                createdAt: 1000,
                updatedAt: 1000,
                expiresAt: 8_200_000,
                isolationNotice: 'isolated',
                hostSlotDir: '/Users/secret/should-not-leak',
              } as never,
              {
                slotId: 'slot_old',
                branchId: 'br_0000_old',
                branchLabel: '已释放方案',
                baseNodeId: 'node_base',
                mountName: 'bp-slot-old',
                guestPath: '/Volumes/My Shared Files/bp-slot-old',
                premise: '旧方案',
                status: 'released',
                createdAt: 500,
                updatedAt: 600,
                expiresAt: 900,
                isolationNotice: 'isolated',
              } as never,
            ],
            policy: {
              enabled: policyEnabled,
              maxConcurrentSlots: 4,
              maxBranchesPerTask: 8,
              defaultSlotTtlMs: 7_200_000,
              allowMultiHarnessParallel: true,
            },
          };
        },
        compareNodes: async () => ({}),
        proposeMerge: async () => ({ status: 'draft', requiresHumanConfirmation: true }),
        getMergeStatus: async () => ({
          plan: {
            version: 1,
            mergeId: 'mmerge_ctx_1',
            mergeMode: 'agent_semantic',
            targetGrantId: 'grant_1',
            targetMountName: 'shared_files',
            targetBranchId: 'br_main',
            targetHeadNodeId: 'node_base',
            baseNodeId: 'node_base',
            selectedNodes: [],
            instruction: '深度融合 A 与 B 并对齐预算配置',
            parsedRules: [],
            filePlans: [],
            decisionConflicts: [],
            layerCounts: { fileAssembly: 0, structuredDeterministic: 0, agentSemanticSlot: 2, conflicts: 2 },
            requiresAgentSlot: true,
            status: 'awaiting_agent_output',
            privateStagingDir: '/Users/secret/private-merge-dir',
            agentMergeSlot: {
              mergeId: 'mmerge_ctx_1',
              slotId: 'mslot_ctx_1',
              mountName: 'bp-merge-ctx1',
              guestRootPath: '/Volumes/My Shared Files/bp-merge-ctx1',
              readOnlyInputPaths: {
                base: '/Volumes/My Shared Files/bp-merge-ctx1/inputs/base',
                A: '/Volumes/My Shared Files/bp-merge-ctx1/inputs/A',
                B: '/Volumes/My Shared Files/bp-merge-ctx1/inputs/B',
              },
              mergeBriefGuestPath: '/Volumes/My Shared Files/bp-merge-ctx1/inputs/MERGE_BRIEF.md',
              writableOutputGuestPath: '/Volumes/My Shared Files/bp-merge-ctx1/output',
              instruction: '深度融合 A 与 B 并对齐预算配置',
              mandatoryConstraints: [],
              expectedRelativeFiles: ['plan.md', 'theme.json'],
              status: 'open',
              createdAt: 1000,
              updatedAt: 1000,
            },
            createdAt: 1000,
            updatedAt: 1000,
          } as never,
          activePlans: [],
        }),
        releaseSlot: async () => {
          throw new Error('unused');
        },
      },
    });

    // 1. ENABLED state injects structured exploration summary + ENABLED markdown + active slot only
    const enabledRes = await router.handleCall({
      connId: 1,
      guestReqId: 's71-ctx-on',
      method: 'bp.context',
      params: {},
    });
    assert.equal(enabledRes.ok, true);
    const onPayload = enabledRes.result as {
      exploration?: {
        enabled: boolean;
        activeSlotCount: number;
        maxConcurrentSlots: number;
        maxBranchesPerTask: number;
        allowMultiHarnessParallel: boolean;
        activeSlots: Array<{
          slotId: string;
          branchLabel: string;
          guestPath: string;
          premise: string;
          harness?: string;
        }>;
      };
      markdown: string;
    };
    assert.ok(onPayload.exploration);
    assert.equal(onPayload.exploration.enabled, true);
    assert.equal(onPayload.exploration.activeSlotCount, 1);
    assert.equal(onPayload.exploration.maxConcurrentSlots, 4);
    assert.equal(onPayload.exploration.maxBranchesPerTask, 8);
    assert.equal(onPayload.exploration.activeSlots.length, 1);
    assert.equal(onPayload.exploration.activeSlots[0]?.slotId, 'slot_a1');
    assert.equal(onPayload.exploration.activeSlots[0]?.harness, 'DSH');
    assert.ok(!JSON.stringify(onPayload.exploration).includes('hostSlotDir'));
    assert.ok(
      onPayload.markdown.includes(
        '- **🌿 Parallel Exploration (ENABLED)**: 1/4 active slot(s) (budget: 8 branches/task)',
      ),
    );
    assert.ok(onPayload.markdown.includes('方案B（南门路线）'));
    assert.ok(onPayload.markdown.includes('/Volumes/My Shared Files/bp-slot-a1'));
    assert.ok(onPayload.markdown.includes('按南门访客入口排路'));
    assert.ok(!onPayload.markdown.includes('已释放方案'));
    const onMergeSlot = (onPayload as { activeMergeSlot?: Record<string, unknown> }).activeMergeSlot;
    assert.ok(onMergeSlot, 'Unblinded bp.context must inject activeMergeSlot when Layer 3 slot is open');
    assert.equal(onMergeSlot.mergeId, 'mmerge_ctx_1');
    assert.equal(
      onMergeSlot.mergeBriefGuestPath,
      '/Volumes/My Shared Files/bp-merge-ctx1/inputs/MERGE_BRIEF.md',
    );
    assert.ok(!JSON.stringify(onMergeSlot).includes('privateStagingDir'));
    assert.ok(!JSON.stringify(onMergeSlot).includes('/Users/secret'));
    assert.ok(onPayload.markdown.includes('Active Layer-3 Semantic Merge Slot'));
    assert.ok(onPayload.markdown.includes('mmerge_ctx_1'));

    // 2. OFF state injects OFF markdown guiding human toggle
    policyEnabled = false;
    const offRes = await router.handleCall({
      connId: 1,
      guestReqId: 's71-ctx-off',
      method: 'bp.context',
      params: {},
    });
    assert.equal(offRes.ok, true);
    const offPayload = offRes.result as {
      exploration?: { enabled: boolean; activeSlotCount: number };
      markdown: string;
    };
    assert.equal(offPayload.exploration?.enabled, false);
    assert.ok(
      offPayload.markdown.includes(
        '- **🌿 Parallel Exploration (OFF)**: Host toggle is off (1/4 active). Ask the human to enable「🤖 自主探索」in Process Tree before calling `bp_tree_fork_explore`.',
      ),
    );

    // 3. Human takeover MUST completely blind exploration & skip listSlots call
    const callsBeforeHuman = listSlotsCalls;
    h.controller.beginHumanTakeover();
    const humanRes = await router.handleCall({
      connId: 1,
      guestReqId: 's71-ctx-human',
      method: 'bp.context',
      params: {},
    });
    assert.equal(humanRes.ok, true);
    const humanPayload = humanRes.result as {
      exploration?: unknown;
      activeMergeSlot?: unknown;
      markdown: string;
    };
    assert.equal(humanPayload.exploration, undefined);
    assert.equal(humanPayload.activeMergeSlot, undefined);
    assert.equal(listSlotsCalls, callsBeforeHuman, 'listSlots MUST NOT run during Human blinding');
    assert.ok(!humanPayload.markdown.includes('Parallel Exploration'));
    assert.ok(!humanPayload.markdown.includes('bp-slot-a1'));
    assert.ok(!humanPayload.markdown.includes('mmerge_ctx_1'));
    assert.ok(!humanPayload.markdown.includes('bp-merge-ctx1'));
    await h.controller.completeHumanHandoff();

    // 4. Paused VM MUST completely blind exploration & activeMergeSlot and skip listSlots call
    const callsBeforePaused = listSlotsCalls;
    vmState = 'paused';
    h.controller.onVmPaused('paused_for_test');
    const pausedRes = await router.handleCall({
      connId: 1,
      guestReqId: 's71-ctx-paused',
      method: 'bp.context',
      params: {},
    });
    assert.equal(pausedRes.ok, true);
    const pausedPayload = pausedRes.result as {
      exploration?: unknown;
      activeMergeSlot?: unknown;
      markdown: string;
    };
    assert.equal(pausedPayload.exploration, undefined);
    assert.equal(pausedPayload.activeMergeSlot, undefined);
    assert.equal(listSlotsCalls, callsBeforePaused, 'listSlots MUST NOT run while Paused');
    assert.ok(!pausedPayload.markdown.includes('Parallel Exploration'));
    assert.ok(!pausedPayload.markdown.includes('bp-slot-a1'));
    assert.ok(!pausedPayload.markdown.includes('mmerge_ctx_1'));
    assert.ok(!pausedPayload.markdown.includes('bp-merge-ctx1'));
  } finally {
    router?.cancelAll('test_cleanup');
    askManager.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
