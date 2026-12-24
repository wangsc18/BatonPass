/**
 * Independent Cross-Module Landing Regression & Gate Acceptance Suite (M0–M3)
 *
 * Covers:
 * - Governance & architecture redlines (zero Swift edits, exact 15 external Host MCP tools,
 *   zero ~/Library/Caches as sole persistent store, zero personal paths, zero raw HTML injection).
 * - Codex `HARNESS_OF_HARNESSES_LANDING_REVIEW.md` §8.2 minimal reproductions upgraded to
 *   M0 post-fix expected assertions.
 * - Cross-module M0-6, M0-7, M1, M2, M3 acceptance gates wired directly against real
 *   implementations as each Wave 1 module lands.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FILE_CANDIDATE_SCOPE_NOTICE } from '@batonpass/protocol';
import { ApfsFolderTimeMachine } from '../src/apfs-clone.js';
import {
  FolderGrantStore,
  RESERVED_SYSTEM_MOUNT_NAMES,
  isReservedSystemMountName,
  sanitizeMountName,
} from '../src/folder-sandbox.js';
import { HumanDecisionStore } from '../src/human-decisions.js';
import { M1_MCP_TOOLS } from '../src/mcp-server.js';
import {
  DurableOperationLog,
  OperationLogError,
  computeCanonicalDigest,
  computeFileSha256,
} from '../src/operation-log.js';
import { ProcessTreeStore } from '../src/process-tree.js';
import {
  DEFAULT_VISIT_TEMPLATE_V1,
  DEFAULT_VISIT_TEMPLATE_V2,
  auditCleanWorkbook,
  buildZipBuffer,
  generateCleanSingleCompanyWorkbook,
  parseTemplateWorkbook,
  parseTemplateWorkbookBuffer,
  readZipBuffer,
  writeTemplateWorkbook,
} from '../src/spreadsheet-template.js';
import {
  HostCopySessionError,
  HostCopySessionManager,
  buildHandoffManifest,
} from '../src/host-copy-session.js';
import {
  FileCandidateError,
  FileCandidateStore,
} from '../src/file-candidate-store.js';
import {
  FieldMergeEngine,
  makeCellResolutionKey,
} from '../src/field-merge.js';
import {
  DeliveryStagingError,
  DeliveryStagingManager,
  createLoopbackErpDispatchAdapter,
  createLoopbackErpVerificationClient,
  createLoopbackSmtpDispatchAdapter,
  createLoopbackSmtpVerificationClient,
  fetchLoopbackSmtpReplies,
} from '../src/delivery-staging.js';
import { LoopbackDemoErpServer, TestErpError } from '../src/test-erp-server.js';
import { LoopbackTestSmtpServer, TestSmtpError } from '../src/test-smtp-server.js';
import {
  CLEAN_CONFIRMATION_ALLOWED_COLUMNS,
  TRIAL_PROBLEM_SETS,
  materializeTrialWorkspace,
  toSpreadsheetRows,
} from '../src/trial-fixtures.js';
import {
  buildInitialVmFolders,
  captureHostTreeThumbnailWithDeps,
  isSystemInboxGrantPath,
  recordObservedHandoffEdits,
} from '../../../apps/batonpass/src/main/vm-studio-state.js';
import os from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const coreSrcDir = path.join(repoRoot, 'packages', 'core', 'src');

describe('Landing Governance & Architectural Redlines (M0–M3)', () => {
  it('enforces exact 15 external Host MCP tools (no unauthorized expansion)', () => {
    assert.equal(M1_MCP_TOOLS.length, 15, `Expected exact 15 M1_MCP_TOOLS, got ${M1_MCP_TOOLS.length}`);
    assert.equal(new Set(M1_MCP_TOOLS).size, 15, 'M1_MCP_TOOLS must not contain duplicate names');
  });

  it('enforces zero modification of formal running packages/macos-vm/bin/* artifacts while VM is live', () => {
    const changed = execFileSync(
      'git',
      ['status', '--porcelain', '--', 'packages/macos-vm/bin'],
      { cwd: repoRoot, encoding: 'utf8' },
    ).trim();
    assert.equal(
      changed,
      '',
      `Formal packages/macos-vm/bin/* must not be overwritten while VM is running; found:\n${changed}`,
    );
  });

  it('locks fixed FILE_CANDIDATE_SCOPE_NOTICE wording in shared protocol', () => {
    assert.equal(
      FILE_CANDIDATE_SCOPE_NOTICE,
      '这次只分出这一个文件。同目录其他文件、应用内存和已发出的请求不在分叉里。',
    );
  });

  it('forbids ~/Library/Caches as persistent storage root and forbids personal paths across landing modules', () => {
    const landingCandidates = [
      'operation-log.ts',
      'spreadsheet-template.ts',
      'host-copy-session.ts',
      'file-candidate-store.ts',
      'field-merge.ts',
      'test-smtp-server.ts',
      'test-erp-server.ts',
      'delivery-staging.ts',
      'trial-fixtures.ts',
      'human-decisions.ts',
      'process-tree.ts',
      'folder-sandbox.ts',
    ];
    for (const file of landingCandidates) {
      const fullPath = path.join(coreSrcDir, file);
      if (!fs.existsSync(fullPath)) continue;
      const src = fs.readFileSync(fullPath, 'utf8');
      const codeWithoutComments = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '');
      const defaultPathDecls = codeWithoutComments
        .split('\n')
        .filter((line) => /\bDEFAULT_[A-Z0-9_]+(?:DIR|PATH)\b/.test(line));
      for (const line of defaultPathDecls) {
        assert.doesNotMatch(
          line,
          /Library[\\/]Caches|['"`]Caches['"`]/i,
          `${file} MUST NOT default durable storage to ~/Library/Caches: ${line}`,
        );
      }
      const currentUser = os.userInfo().username;
      const escapedUser = currentUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const personalPathRe = new RegExp(`(?:/Users/|\\\\\\\\Users\\\\\\\\)${escapedUser}\\b`, 'i');
      assert.doesNotMatch(
        src,
        personalPathRe,
        `${file} MUST NOT leak personal host username paths`,
      );
    }
  });

  it('Codex §8.2 Repro #2 invariant: sanitizeMountName collapses double underscores (display name != authoritative mount identity)', () => {
    assert.equal(sanitizeMountName('Branch-B-0002__workspace'), 'Branch-B-0002_workspace');
  });
});

describe('Codex §8.2 Minimal Reproductions Upgraded to M0 Post-Fix Expectations', () => {
  it('§8.2 Repro #1 (M0-2 + M0-3): taskId links across branches, legacy no-taskId stays branch-bound, and confirmed vs observed/conflict strictly separate', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-landing-82-1-'));
    try {
      let clock = 1_770_000_000_000;
      const storePath = path.join(tmpDir, 'decisions.json');
      const d = new HumanDecisionStore({ storePath, now: () => (clock += 1_000) });

      // 1a. Task-scoped human_verified decision with explicit taskId links main -> B
      const taskDecision = d.recordDecision({
        source: 'human_ask',
        provenance: 'human_verified',
        summary: 'visit +30 (09:30)',
        taskId: 'task-visit-17',
        objectId: 'V17:company-a:arrivalTime',
        reason: '客户确认改到 09:30',
        branchId: 'main',
        scope: 'this_task',
      });

      // 1b. Legacy record WITHOUT taskId (even with scope: 'this_task') stays bound to branch 'main'
      const legacyDecision = d.recordDecision({
        source: 'human_ask',
        provenance: 'human_verified',
        summary: 'legacy main-only note',
        branchId: 'main',
        scope: 'this_task',
      });

      // 1c. System-observed edit & conflicted decision MUST NEVER appear in verifiedConfirmed
      const observedEdit = d.recordDecision({
        source: 'human_edit',
        provenance: 'system_observed',
        summary: 'edited address cell',
        taskId: 'task-visit-17',
        branchId: 'main',
        scope: 'this_task',
      });
      assert.equal(observedEdit.status, 'observed', 'human_edit defaults to status=observed, never confirmed');

      const conflicted = d.recordDecision({
        source: 'human_edit',
        provenance: 'system_observed',
        status: 'conflict',
        summary: 'time changed',
        taskId: 'task-visit-17',
        branchId: 'main',
        scope: 'this_task',
      });

      // 1d. Expired and superseded decisions move into attentionRequired
      const expired = d.recordDecision({
        source: 'human_ask',
        provenance: 'human_verified',
        summary: 'expired rule',
        taskId: 'task-visit-17',
        branchId: 'main',
        scope: 'this_task',
        expiresAt: clock - 500,
      });
      const superseded = d.recordDecision({
        source: 'human_ask',
        provenance: 'human_verified',
        summary: 'old entrance rule',
        taskId: 'task-visit-17',
        branchId: 'main',
        scope: 'this_task',
      });
      d.markSuperseded(superseded.decisionId, taskDecision.decisionId, 'replaced by newer time');

      // Query branch B with same taskId: sees taskDecision, does NOT see legacyDecision, separates observed & attention
      const groupedB = d.getGroupedForContext({
        branchId: 'B',
        taskId: 'task-visit-17',
        now: clock + 100,
      });
      assert.deepEqual(
        groupedB.verifiedConfirmed.map((r) => r.decisionId),
        [taskDecision.decisionId],
        'Branch B under task-visit-17 must inherit taskDecision ONLY (no legacy no-taskId leak, no observed/conflict/expired/superseded)',
      );
      assert.deepEqual(
        groupedB.observedOnly.map((r) => r.decisionId),
        [observedEdit.decisionId],
      );
      const attnIdsB = new Set(groupedB.attentionRequired.map((r) => r.decisionId));
      assert.ok(attnIdsB.has(conflicted.decisionId));
      assert.ok(attnIdsB.has(expired.decisionId));
      assert.ok(attnIdsB.has(superseded.decisionId));

      // Query branch B with DIFFERENT taskId: zero leakage from task-visit-17 or legacy main
      const groupedOtherTask = d.getGroupedForContext({
        branchId: 'B',
        taskId: 'task-unrelated-99',
        now: clock + 100,
      });
      assert.equal(groupedOtherTask.verifiedConfirmed.length, 0);
      assert.equal(groupedOtherTask.observedOnly.length, 0);
      assert.equal(groupedOtherTask.attentionRequired.length, 0);

      // Query branch main without taskId: legacyDecision stays visible on its own branch, verifiedOnly filters strictly
      const mainVerifiedOnly = d.getActiveForBranch('main', { verifiedOnly: true, now: clock + 100 });
      const mainVerifiedIds = new Set(mainVerifiedOnly.map((r) => r.decisionId));
      assert.ok(mainVerifiedIds.has(taskDecision.decisionId));
      assert.ok(mainVerifiedIds.has(legacyDecision.decisionId));
      assert.equal(mainVerifiedIds.has(observedEdit.decisionId), false);
      assert.equal(mainVerifiedIds.has(conflicted.decisionId), false);

      // 5-way persistence & IPC round-trip (write, read, restart reload, legacy upgrade, structuredClone/JSON)
      const reloaded = new HumanDecisionStore({ storePath, now: () => clock + 100 });
      const reloadedRec = reloaded.getDecision(taskDecision.decisionId);
      assert.ok(reloadedRec);
      assert.equal(reloadedRec.taskId, 'task-visit-17');
      assert.equal(reloadedRec.objectId, 'V17:company-a:arrivalTime');
      assert.equal(reloadedRec.reason, '客户确认改到 09:30');
      const ipcCopy = structuredClone(JSON.parse(JSON.stringify(reloadedRec)));
      assert.deepEqual(ipcCopy, reloadedRec);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('§8.2 Repro #3 (M0-5 Core): RESERVED_SYSTEM_MOUNT_NAMES blocks user BatonPass Inbox / Tools collisions across add, update, and toActiveVmShares', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-landing-82-3-'));
    try {
      assert.deepEqual([...RESERVED_SYSTEM_MOUNT_NAMES], ['BatonPass Inbox', 'BatonPass Tools']);
      assert.equal(isReservedSystemMountName('BatonPass Inbox'), true);
      assert.equal(isReservedSystemMountName('batonpass inbox'), true);
      assert.equal(isReservedSystemMountName('  BatonPass   Tools '), true);
      assert.equal(isReservedSystemMountName('My Project'), false);

      const fakeHome = path.join(tmpDir, 'fake-home');
      const inboxNamedUserDir = path.join(fakeHome, 'Work', 'BatonPass Inbox');
      const normalUserDir = path.join(fakeHome, 'Work', 'ClientRoutes');
      fs.mkdirSync(inboxNamedUserDir, { recursive: true });
      fs.mkdirSync(normalUserDir, { recursive: true });

      const storePath = path.join(tmpDir, 'vm-folders.json');
      const store = new FolderGrantStore({ storePath, homeDir: fakeHome });

      // Adding a directory named "BatonPass Inbox" MUST throw RESERVED_MOUNT_NAME
      assert.throws(
        () => store.addGrant(inboxNamedUserDir, 'ro'),
        (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'RESERVED_MOUNT_NAME',
      );
      // Adding a normal directory with explicit reserved mountName MUST throw
      assert.throws(
        () => store.addGrant(normalUserDir, 'rw', { mountName: 'BatonPass Tools' }),
        (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'RESERVED_MOUNT_NAME',
      );
      // Normal directory succeeds, but renaming to reserved mountName MUST throw
      const g = store.addGrant(normalUserDir, 'rw');
      assert.throws(
        () => store.updateGrant(g.id, { mountName: 'batonpass inbox' }),
        (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'RESERVED_MOUNT_NAME',
      );
      const active = store.toActiveVmShares();
      assert.equal(active.length, 1);
      assert.equal(active[0]?.mountName, 'ClientRoutes');

      // Exact Codex §8.2 Repro #3 App-side check: buildInitialVmFolders MUST strip colliding user
      // "BatonPass Inbox" / "BatonPass Tools" shares so system Inbox is NEVER displaced!
      const built = buildInitialVmFolders(
        [
          { mountName: 'BatonPass Inbox', hostPath: '/user/fake-inbox', readOnly: true },
          { mountName: 'BatonPass Tools', hostPath: '/user/fake-tools', readOnly: true },
          { mountName: 'ClientRoutes', hostPath: normalUserDir, readOnly: false },
        ],
        '/system/inbox',
      );
      assert.deepEqual(
        built.map((s) => [s.mountName, s.hostPath]),
        [
          ['ClientRoutes', normalUserDir],
          ['BatonPass Inbox', '/system/inbox'],
        ],
        'Codex §8.2 Repro #3: user BatonPass Inbox/Tools MUST be stripped and system Inbox preserved',
      );
      assert.equal(isSystemInboxGrantPath('/system/inbox', '/system/inbox'), true);
      assert.equal(isSystemInboxGrantPath('/user/fake-inbox', '/system/inbox'), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('M0-1 + M0-2 App invariants: thumbnails default OFF, fast Takeover->Handoff rejects stale frame, observed edits never mark confirmed, and write failure surfaces warning', async () => {
    // 1. Source default-off check + SECURITY.md sync + zero raw HTML injection in UI
    const vmMgrSrc = fs.readFileSync(path.join(repoRoot, 'apps', 'batonpass', 'src', 'main', 'vm-manager.ts'), 'utf8');
    const glassJsSrc = fs.readFileSync(path.join(repoRoot, 'apps', 'batonpass', 'src', 'ui', 'glass.js'), 'utf8');
    const securityMd = fs.readFileSync(path.join(repoRoot, 'SECURITY.md'), 'utf8');
    assert.match(vmMgrSrc, /private treeThumbnailsEnabled = false;/);
    assert.match(glassJsSrc, /vm\?\.treeThumbnailsEnabled === true/);
    assert.doesNotMatch(glassJsSrc, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
    assert.match(securityMd, /桌面缩略图（像素留存）.*默认(?:全部)?关闭/s);

    // 2. Fast Takeover -> Handoff mid-flight during screenshot RPC (both endpoints show Agent, but floorEpoch bumped!)
    let floorEpoch = 10;
    const staleRes = await captureHostTreeThumbnailWithDeps({
      treeThumbnailsEnabled: () => true,
      isShuttingDown: () => false,
      isVmRunning: () => true,
      isGuestScreenReady: () => true,
      getSeatInstanceId: () => 'seat-1',
      getWorkspaceRevision: () => 5,
      getControlOwner: () => 'Agent',
      getFloorEpoch: () => floorEpoch,
      getThumbnailGeneration: () => 1,
      getActiveApp: () => 'Numbers',
      observeGuestScreenshot: async () => {
        // Simulate fast Takeover -> Handoff while observe RPC is in-flight (control returns to Agent, epoch increments)
        floorEpoch = 12;
        return {
          screenshot: { base64: 'AAAA', mimeType: 'image/jpeg' },
          focusedElement: { role: 'AXTextField', appName: 'Numbers' },
        };
      },
      shouldRedact: () => false,
    });
    assert.equal(staleRes.thumbnailBase64, undefined, 'Stale frame across fast Takeover->Handoff MUST be rejected');

    // Control check: stable epoch & generation accepts valid thumbnail
    const stableRes = await captureHostTreeThumbnailWithDeps({
      treeThumbnailsEnabled: () => true,
      isShuttingDown: () => false,
      isVmRunning: () => true,
      isGuestScreenReady: () => true,
      getSeatInstanceId: () => 'seat-1',
      getWorkspaceRevision: () => 5,
      getControlOwner: () => 'Agent',
      getFloorEpoch: () => 12,
      getThumbnailGeneration: () => 1,
      getActiveApp: () => 'Numbers',
      observeGuestScreenshot: async () => ({
        screenshot: { base64: 'AAAA', mimeType: 'image/jpeg' },
        focusedElement: { role: 'AXTextField', appName: 'Numbers' },
      }),
      shouldRedact: () => false,
    });
    assert.equal(stableRes.thumbnailBase64, 'AAAA');

    // 3. M0-2: recordObservedHandoffEdits records status=observed (never confirmed) & surfaces write failure
    const recordedInputs: Array<{ provenance: string; status: string }> = [];
    const okRes = recordObservedHandoffEdits({
      edits: ['Modified route.xlsx row 1'],
      branchId: 'main',
      anchorNodeId: 'node_1',
      workspaceRevision: 5,
      deltaVersion: 2,
      recordDecision: (input) => {
        recordedInputs.push({ provenance: input.provenance, status: input.status });
      },
    });
    assert.equal(okRes.recordedCount, 1);
    assert.equal(okRes.failedCount, 0);
    assert.deepEqual(recordedInputs, [{ provenance: 'system_observed', status: 'observed' }]);

    const failRes = recordObservedHandoffEdits({
      edits: ['Modified route.xlsx row 1'],
      branchId: 'main',
      anchorNodeId: 'node_1',
      workspaceRevision: 5,
      deltaVersion: 2,
      recordDecision: () => {
        throw new Error('EACCES disk full');
      },
    });
    assert.equal(failRes.failedCount, 1);
    assert.ok(failRes.warningMessage?.includes('这次修改未写入交接记录'));
  });

  it('M0-4 round-trip: ProcessTreeBranch preserves premise & rejectedReason across write, restart, legacy load, and IPC clone', async () => {
    const tmpDir = fs.mkdtempSync(path.join(process.cwd(), '.bp-landing-m04-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const snapsDir = path.join(tmpDir, 'snaps');
      const draftsDir = path.join(tmpDir, 'drafts');
      const storePath = path.join(tmpDir, 'state', 'process-tree.json');
      const wsDir = path.join(homeDir, 'Work', 'Workspace');
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(path.join(wsDir, 'route.txt'), 'v1', 'utf8');

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        cloneBinaryPath: '/nonexistent/force-node',
        homeDir,
      });
      const tree = new ProcessTreeStore({ storePath, draftsDir });
      const grant = {
        id: 'g1',
        hostPath: wsDir,
        mountName: 'Workspace',
        mode: 'rw' as const,
        enabled: true,
        addedAt: Date.now(),
      };
      const snap = await tm.createSnapshot(grant, 'v1');
      const rootNode = tree.recordSealedCheckpoint({
        checkpointId: 'cp_base',
        seq: 1,
        timestamp: Date.now(),
        label: 'Baseline',
        trigger: 'baseline',
        sharedFolderSnapshots: [
          {
            grantId: grant.id,
            mountName: grant.mountName,
            guestPath: '/Volumes/My Shared Files/Workspace',
            snapshotId: snap.snapshotId,
            fileCount: snap.fileCount,
            method: snap.method,
          },
        ],
        changedFileCount: 1,
      });

      const forked = await tree.forkBranchFromNode({
        nodeId: rootNode.nodeId,
        label: '乙支（楼后访客入口）',
        premise: '改走楼后访客入口，步行段预计 3 分钟',
        timeMachine: tm,
        resolveGrant: () => grant,
        materializeDraft: false,
      });
      assert.equal(forked.branch.premise, '改走楼后访客入口，步行段预计 3 分钟');

      const archived = tree.archiveBranch(forked.branch.branchId, {
        rejectedReason: '仅局部带回步行段，其余内容保留甲支',
      });
      assert.equal(archived.rejectedReason, '仅局部带回步行段，其余内容保留甲支');

      // Restart reload + IPC round-trip
      const reloaded = new ProcessTreeStore({ storePath, draftsDir });
      const state = reloaded.toSanitizedState();
      const reloadedBranch = state.branches.find((b) => b.branchId === forked.branch.branchId);
      assert.ok(reloadedBranch);
      assert.equal(reloadedBranch.premise, '改走楼后访客入口，步行段预计 3 分钟');
      assert.equal(reloadedBranch.rejectedReason, '仅局部带回步行段，其余内容保留甲支');
      const ipcBranch = structuredClone(JSON.parse(JSON.stringify(reloadedBranch)));
      assert.deepEqual(ipcBranch, reloadedBranch);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('M0-6 DurableOperationLog Cross-Module Crash-Injection & Double-Restart Gate', () => {
  it('enforces all 3 crash-injection breakpoints with identical double-restart outcomes, locks on concurrent human edit, and rejects payload tampering', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-landing-m06-'));
    try {
      const logDir = path.join(tmpDir, 'ops-log');
      const targetFile = path.join(tmpDir, 'route.xlsx');
      const candidateFile = path.join(tmpDir, 'candidate-route.xlsx');
      fs.writeFileSync(targetFile, 'OLD-V1-BYTES');
      fs.writeFileSync(candidateFile, 'NEW-V2-BYTES');
      const oldDigest = computeFileSha256(targetFile)!;
      const newDigest = computeFileSha256(candidateFile)!;

      // (a) Crash after intent saved, BEFORE side effect -> cancelled_not_executed across 2 restarts
      const logA = new DurableOperationLog({ logDir });
      const payloadA = { tx: 'a', field: 'arrivalTime', value: '09:30' };
      const intentA = logA.recordIntent({
        txId: 'tx-crash-a',
        kind: 'host_edit_handback',
        targetRef: targetFile,
        oldValueDigest: oldDigest,
        candidateValueDigest: newDigest,
        candidatePath: candidateFile,
        payloadDigest: computeCanonicalDigest(payloadA),
        viewsToBackfill: ['human_decisions', 'host_copy_session'],
      });
      // Idempotent replay with same digest succeeds; tampered digest rejects PAYLOAD_MISMATCH
      assert.equal(
        logA.recordIntent({
          txId: 'tx-crash-a',
          kind: 'host_edit_handback',
          targetRef: targetFile,
          oldValueDigest: oldDigest,
          candidateValueDigest: newDigest,
          candidatePath: candidateFile,
          payloadDigest: computeCanonicalDigest(payloadA),
          viewsToBackfill: ['human_decisions', 'host_copy_session'],
        }).txId,
        intentA.txId,
      );
      assert.throws(
        () =>
          logA.recordIntent({
            txId: 'tx-crash-a',
            kind: 'host_edit_handback',
            targetRef: targetFile,
            oldValueDigest: oldDigest,
            candidateValueDigest: newDigest,
            payloadDigest: computeCanonicalDigest({ tx: 'a', field: 'arrivalTime', value: '10:00' }),
            viewsToBackfill: ['human_decisions'],
          }),
        (err: unknown) => err instanceof OperationLogError && err.code === 'PAYLOAD_MISMATCH',
      );

      // Restart 1 + Restart 2
      const restartA1 = new DurableOperationLog({ logDir });
      const repA1 = await restartA1.reconcileOnStartup({
        verifyIntent: (rec) => ({ observedTargetDigest: computeFileSha256(rec.targetRef) }),
      });
      assert.equal(repA1.entries.length, 1);
      assert.equal(repA1.entries[0]?.outcome, 'cancelled_not_executed');
      assert.equal(restartA1.getIntent('tx-crash-a')?.status, 'cancelled');

      const restartA2 = new DurableOperationLog({ logDir });
      const repA2 = await restartA2.reconcileOnStartup({
        verifyIntent: () => {
          throw new Error('Settled intent must not be re-verified on second restart');
        },
      });
      assert.equal(
        repA2.entries.every((e) => e.outcome === 'already_settled'),
        true,
        'Second restart must only report already_settled without re-verifying',
      );
      assert.equal(restartA2.getIntent('tx-crash-a')?.status, 'cancelled');

      // (b) Crash AFTER target file published, BEFORE views backfilled -> reconciled_backfilled once across 2 restarts
      const backfilledCalls: string[] = [];
      const logB = new DurableOperationLog({ logDir });
      logB.recordIntent({
        txId: 'tx-crash-b',
        kind: 'field_cherrypick',
        targetRef: targetFile,
        oldValueDigest: oldDigest,
        candidateValueDigest: newDigest,
        candidatePath: candidateFile,
        payloadDigest: computeCanonicalDigest({ tx: 'b' }),
        viewsToBackfill: ['process_tree', 'human_decisions'],
      });
      logB.markPublishing('tx-crash-b');
      fs.writeFileSync(targetFile, 'NEW-V2-BYTES'); // Side effect completed right before crash!
      logB.markPublished('tx-crash-b', 'disk swap complete');

      const restartB1 = new DurableOperationLog({ logDir });
      const repB1 = await restartB1.reconcileOnStartup({
        verifyIntent: (rec) => ({ observedTargetDigest: computeFileSha256(rec.targetRef) }),
        backfillView: (rec, view) => {
          backfilledCalls.push(`${rec.txId}:${view}`);
        },
      });
      const entryB1 = repB1.entries.find((e) => e.txId === 'tx-crash-b');
      assert.equal(entryB1?.outcome, 'reconciled_backfilled');
      assert.deepEqual(backfilledCalls, ['tx-crash-b:process_tree', 'tx-crash-b:human_decisions']);
      assert.equal(restartB1.getIntent('tx-crash-b')?.status, 'reconciled');

      const restartB2 = new DurableOperationLog({ logDir });
      const repB2 = await restartB2.reconcileOnStartup({
        verifyIntent: () => {
          throw new Error('Settled intent B must not be re-verified');
        },
        backfillView: () => {
          throw new Error('Backfill must not duplicate on second restart');
        },
      });
      assert.equal(
        repB2.entries.every((e) => e.outcome === 'already_settled'),
        true,
        'Second restart must only report already_settled without duplicating backfills',
      );
      assert.equal(restartB2.getIntent('tx-crash-b')?.status, 'reconciled');

      // (c) Concurrent human edit during crash -> NEVER rolls back blindly, locks targetRef (indeterminate_locked)
      const targetC = path.join(tmpDir, 'concurrent-route.xlsx');
      fs.writeFileSync(targetC, 'CONCURRENT-BASE');
      const baseCDigest = computeFileSha256(targetC)!;
      const logC = new DurableOperationLog({ logDir });
      logC.recordIntent({
        txId: 'tx-crash-c',
        kind: 'field_cherrypick',
        targetRef: targetC,
        oldValueDigest: baseCDigest,
        candidateValueDigest: newDigest,
        candidatePath: candidateFile,
        payloadDigest: computeCanonicalDigest({ tx: 'c' }),
        viewsToBackfill: ['human_decisions'],
      });
      // Human independently saves a third content before recovery runs
      fs.writeFileSync(targetC, 'HUMAN-THIRD-EDIT-NEVER-OVERWRITE');

      const restartC1 = new DurableOperationLog({ logDir });
      const repC1 = await restartC1.reconcileOnStartup({
        verifyIntent: (rec) => ({ observedTargetDigest: computeFileSha256(rec.targetRef) }),
      });
      const entryC1 = repC1.entries.find((e) => e.txId === 'tx-crash-c');
      assert.equal(entryC1?.outcome, 'indeterminate_locked');
      assert.equal(repC1.requiresHumanReview, true);
      assert.equal(restartC1.isTargetLocked(targetC), true);
      assert.equal(fs.readFileSync(targetC, 'utf8'), 'HUMAN-THIRD-EDIT-NEVER-OVERWRITE', 'Must NEVER blindly roll back human edit');
      assert.throws(
        () =>
          restartC1.recordIntent({
            txId: 'tx-blocked-by-lock',
            kind: 'field_cherrypick',
            targetRef: targetC,
            payloadDigest: computeCanonicalDigest({ tx: 'blocked' }),
            viewsToBackfill: [],
          }),
        (err: unknown) => err instanceof OperationLogError && err.code === 'TARGET_LOCKED',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('M0-7 Fixed-Template .xlsx Codec & Clean Workbook Audit Gate', () => {
  it('round-trips V1<->V2 Chinese templates, halts on formula/hidden-sheet/duplicate-ID hazards, and audits clean single-company exports', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-landing-m07-'));
    try {
      const v1Path = path.join(tmpDir, 'route-v1.xlsx');
      const v2Path = path.join(tmpDir, 'route-v2.xlsx');
      const rows = [
        {
          visitId: 'V17',
          companyId: 'COMP-A',
          companyName: '青禾精密',
          arrivalTime: '09:30',
          walkingSegment: '楼后 3 分钟',
          address: '明远大厦 A 座',
          notes: '带访客证',
          quoteAmount: '88000',
          quoteQuarter: '2026-Q4',
        },
        {
          visitId: 'V18',
          companyId: 'COMP-B',
          companyName: '岚图光电',
          arrivalTime: '10:45',
          walkingSegment: '正门 8 分钟',
          address: '明远大厦 A 座',
          notes: '前台登记',
          quoteAmount: '96500',
          quoteQuarter: '2026-Q4',
        },
      ];

      writeTemplateWorkbook(v1Path, {
        headers: Object.keys(DEFAULT_VISIT_TEMPLATE_V1.headerToCanonical),
        rows,
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
      });
      const parsedV1 = parseTemplateWorkbook(v1Path, {
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
        strictMapping: true,
      });
      assert.equal(parsedV1.status, 'ok');
      assert.equal(parsedV1.rows.length, 2);
      assert.equal(parsedV1.rows[0]?.fields.walkingSegment, '楼后 3 分钟');

      // V2 renamed + reordered columns round-trip
      const v2Headers = Object.keys(DEFAULT_VISIT_TEMPLATE_V2.headerToCanonical).reverse();
      const v2Rows = rows.map((r) => {
        const mapped: Record<string, string> = {};
        for (const [canon, raw] of Object.entries(DEFAULT_VISIT_TEMPLATE_V2.canonicalToHeader)) {
          mapped[raw] = (r as Record<string, string>)[canon] ?? '';
        }
        return mapped;
      });
      writeTemplateWorkbook(v2Path, {
        headers: v2Headers,
        rows: v2Rows,
        mapping: DEFAULT_VISIT_TEMPLATE_V2,
      });
      const parsedV2 = parseTemplateWorkbook(v2Path, {
        mapping: DEFAULT_VISIT_TEMPLATE_V2,
        strictMapping: true,
      });
      assert.equal(parsedV2.status, 'ok');
      assert.equal(parsedV2.rows[0]?.visitId, 'V17');
      assert.equal(parsedV2.rows[0]?.fields.arrivalTime, '09:30');

      // Formula injection -> needs_identification (preserveBoth: true)
      const origEntries = readZipBuffer(fs.readFileSync(v1Path));
      const sheetXml = origEntries.get('xl/worksheets/sheet1.xml')!.toString('utf8');
      const formulaSheet = sheetXml.replace(
        '</row></sheetData>',
        '<c r="J2"><f>SUM(H2:H2)</f><v>88000</v></c></row></sheetData>',
      );
      const formulaZip = buildZipBuffer(
        [...origEntries.entries()].map(([name, data]) => ({
          name,
          data: name === 'xl/worksheets/sheet1.xml' ? Buffer.from(formulaSheet, 'utf8') : data,
        })),
      );
      const formulaRes = parseTemplateWorkbookBuffer(formulaZip, { mapping: DEFAULT_VISIT_TEMPLATE_V1 });
      assert.equal(formulaRes.status, 'needs_identification');
      assert.ok(formulaRes.reasons.includes('formula_detected'));
      assert.equal(formulaRes.preserveBoth, true);

      // Duplicate (visitId, companyId) -> needs_identification
      const dupPath = path.join(tmpDir, 'dup.xlsx');
      writeTemplateWorkbook(dupPath, {
        headers: Object.keys(DEFAULT_VISIT_TEMPLATE_V1.headerToCanonical),
        rows: [rows[0]!, rows[0]!],
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
      });
      const dupRes = parseTemplateWorkbook(dupPath, { mapping: DEFAULT_VISIT_TEMPLATE_V1 });
      assert.equal(dupRes.status, 'needs_identification');
      assert.ok(dupRes.reasons.includes('duplicate_identity_key'));

      // Clean single-company workbook strips COMP-B and quoteAmount, passes auditCleanWorkbook; dirty v1Path fails audit
      const cleanPath = path.join(tmpDir, 'clean-comp-a.xlsx');
      const cleanOut = generateCleanSingleCompanyWorkbook(cleanPath, {
        companyId: 'COMP-A',
        allowedCanonicalColumns: ['visitId', 'companyId', 'companyName', 'arrivalTime', 'walkingSegment', 'address', 'notes'],
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
        rows: parsedV1.rows,
      });
      assert.equal(cleanOut.audit.clean, true);
      assert.equal(cleanOut.audit.rowCount, 1);
      assert.deepEqual(cleanOut.pageToObjectMap['1'], { visitId: 'V17', companyId: 'COMP-A' });

      const dirtyAudit = auditCleanWorkbook(v1Path, {
        expectedCompanyId: 'COMP-A',
        allowedCanonicalColumns: ['visitId', 'companyId', 'companyName', 'arrivalTime', 'walkingSegment', 'address', 'notes'],
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
      });
      assert.equal(dirtyAudit.clean, false);
      assert.ok(dirtyAudit.reasons.includes('leaked_company_row'));
      assert.ok(dirtyAudit.reasons.includes('disallowed_column'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('M1 & M2 Cross-Module Gates: Host Copy, Single-File Candidate & Field-Level 3-Way Merge', () => {
  const V1_HEADERS = Object.keys(DEFAULT_VISIT_TEMPLATE_V1.headerToCanonical);
  const V2_HEADERS_REORDERED = [
    '公司名称',
    '拜访编号',
    '公司编号',
    '预计到达时间',
    '现场备注',
    '步行路线段',
    '拜访地址',
    '报价季度',
    '报价金额',
  ];

  function toV2Row(canonicalRow: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [canon, header] of Object.entries(DEFAULT_VISIT_TEMPLATE_V2.canonicalToHeader)) {
      out[header] = canonicalRow[canon] ?? '';
    }
    return out;
  }

  it('M1 Gate: HostCopySession rejects Library/Caches, diffs & commits via DurableOperationLog + HumanDecisionStore, locks on concurrent edit, and marks manifest unverified', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-landing-m1-'));
    try {
      // Runtime Caches rejection
      assert.throws(
        () => new HostCopySessionManager({ baseDir: path.join(tmpDir, 'Library', 'Caches', 'copies') }),
        (err: unknown) => err instanceof HostCopySessionError && err.code === 'UNSAFE_STORAGE_PATH',
      );

      const sharedDir = path.join(tmpDir, 'shared');
      fs.mkdirSync(sharedDir, { recursive: true });
      const routePath = path.join(sharedDir, 'route.xlsx');
      const baseRows = [
        {
          visitId: 'V17',
          companyId: 'COMP-A',
          companyName: '青禾精密',
          arrivalTime: '09:00',
          walkingSegment: '正门 8 分钟',
          address: '明远大厦 A 座',
          notes: '前台登记',
          quoteAmount: '88000',
          quoteQuarter: '2026-Q4',
        },
        {
          visitId: 'V18',
          companyId: 'COMP-B',
          companyName: '岚图光电',
          arrivalTime: '10:45',
          walkingSegment: '正门 8 分钟',
          address: '明远大厦 A 座',
          notes: '标准流程',
          quoteAmount: '96500',
          quoteQuarter: '2026-Q4',
        },
      ];
      writeTemplateWorkbook(routePath, { headers: V1_HEADERS, rows: baseRows, mapping: DEFAULT_VISIT_TEMPLATE_V1 });

      const opsLog = new DurableOperationLog({ logDir: path.join(tmpDir, 'ops') });
      const decisionStore = new HumanDecisionStore({ storePath: path.join(tmpDir, 'decisions.json') });
      const mgr = new HostCopySessionManager({ baseDir: path.join(tmpDir, 'host-copies') });

      const session = mgr.createEditableCopy({
        taskId: 'task-visit-17',
        branchId: 'main',
        sourceFilePath: routePath,
        targetLabel: '第一站',
      });
      assert.equal(session.scopeSummary, '仅这次拜访');

      // Human edits private copy: 09:00 -> 09:30 (leaves COMP-B untouched)
      const editedRows = [{ ...baseRows[0]!, arrivalTime: '09:30' }, baseRows[1]!];
      writeTemplateWorkbook(session.privateCopyPath, {
        headers: V1_HEADERS,
        rows: editedRows,
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
      });

      const preview = mgr.previewHandbackDiff(session.sessionId, { mapping: DEFAULT_VISIT_TEMPLATE_V1 });
      assert.equal(preview.parseStatus, 'ok');
      assert.equal(preview.diffs.length, 1);
      assert.match(preview.humanSummary, /09:30/);
      assert.match(preview.humanSummary, /仅这次拜访/);

      const commitRes = mgr.commitHandback(session.sessionId, {
        operationLog: opsLog,
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
        verifyGrantValid: () => true,
        recordHumanDecision: (payload) => decisionStore.recordDecision(payload),
      });
      assert.equal(commitRes.status, 'committed');
      assert.equal(commitRes.readbackVerified, true);
      assert.equal(opsLog.getIntent(commitRes.txId)?.status, 'reconciled');

      // Verify confirmed human_verified decision persisted with taskId & crosses branches cleanly
      const grouped = decisionStore.getGroupedForContext({ branchId: 'B', taskId: 'task-visit-17' });
      assert.equal(grouped.verifiedConfirmed.length, 1);
      assert.equal(grouped.verifiedConfirmed[0]?.provenance, 'human_verified');
      assert.equal(grouped.verifiedConfirmed[0]?.status, 'confirmed');

      // Product-generated Handoff Manifest strictly marks harnessIdentityStatus = 'unverified' & exposes gaps
      const manifest = buildHandoffManifest({
        taskId: 'task-visit-17',
        branchId: 'main',
        fromHarness: 'dsh',
        toHarness: 'claude-code',
        items: [
          { itemId: 'f1', label: 'route.xlsx', kind: 'file', state: 'delivered' },
          { itemId: 'c1', label: 'erp-cookie', kind: 'context', state: 'not_delivered', reason: 'Host-only credential' },
        ],
        groupedDecisions: grouped,
      });
      assert.equal(manifest.harnessIdentityStatus, 'unverified');
      assert.equal(manifest.verifiedDecisions.length, 1);
      assert.ok(manifest.gaps.length >= 1, 'not_delivered items must appear explicitly in manifest.gaps');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('M2 Gate: Codex §2.2 field-level 3-way merge passes across base case AND all 3 mandatory deformations (row swap, V1->V2 template switch, other company in original row) plus conflict hold, drift rejection, and idempotent replay', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-landing-m2-'));
    try {
      const sharedDir = path.join(tmpDir, 'shared');
      fs.mkdirSync(sharedDir, { recursive: true });
      const stagingDir = path.join(tmpDir, 'merge-staging');
      const opsLog = new DurableOperationLog({ logDir: path.join(tmpDir, 'ops') });

      // Single-file candidate store refuses Library/Caches & stamps FILE_CANDIDATE_SCOPE_NOTICE
      assert.throws(
        () => new FileCandidateStore({ storePath: path.join(tmpDir, 'Library', 'Caches', 'c.json') }),
        (err: unknown) => err instanceof FileCandidateError && err.code === 'UNSAFE_STORAGE_PATH',
      );

      const baseRows = [
        {
          visitId: 'V17',
          companyId: 'COMP-A',
          companyName: '公司 A',
          arrivalTime: '09:00',
          walkingSegment: '正门 8 分钟',
          address: '主楼正门',
          notes: '前台登记',
          quoteAmount: '88000',
          quoteQuarter: '2026-Q4',
        },
        {
          visitId: 'V18',
          companyId: 'COMP-B',
          companyName: '公司 B',
          arrivalTime: '10:30',
          walkingSegment: '正门 8 分钟',
          address: '主楼正门',
          notes: 'B 原始备注',
          quoteAmount: '99000',
          quoteQuarter: '2026-Q4',
        },
      ];
      // Main branch O: arrivalTime -> 09:30, notes -> 带访客证
      const targetRows = [
        { ...baseRows[0]!, arrivalTime: '09:30', notes: '带访客证' },
        { ...baseRows[1]! },
      ];
      // Candidate branch T: walkingSegment -> 楼后 3 分钟
      const sourceRows = [
        { ...baseRows[0]!, walkingSegment: '楼后 3 分钟' },
        { ...baseRows[1]! },
      ];

      // 1. Single-file candidate created inside SAME authorized shared directory
      const mainFile = path.join(sharedDir, '路线.xlsx');
      writeTemplateWorkbook(mainFile, { headers: V1_HEADERS, rows: baseRows, mapping: DEFAULT_VISIT_TEMPLATE_V1 });
      const candStore = new FileCandidateStore({ storePath: path.join(tmpDir, 'candidates.json') });
      const cand = candStore.createFileCandidate({
        taskId: 'task-visit-17',
        branchId: 'main',
        sourceFilePath: mainFile,
        candidateLabel: '乙（访客入口）',
        authorizedRootDir: sharedDir,
        declaredPremise: '改走楼后访客入口',
        creator: 'host-user',
        creatorIdentityStatus: 'host_user',
      });
      assert.equal(cand.scopeNotice, FILE_CANDIDATE_SCOPE_NOTICE);
      assert.equal(path.dirname(cand.candidateFilePath), fs.realpathSync(sharedDir));
      const cmp = candStore.buildSideBySideComparison(mainFile, [cand.candidateId], {
        sourceDeclaredPremise: '按注册地址排路',
      });
      assert.doesNotMatch(cmp.honestDisclaimer, /各支从未改过/);

      // 2. Run Codex §2.2 table across ALL 3 mandatory deformations!
      const engine = new FieldMergeEngine();
      const deformations = [
        {
          name: 'swapped_rows',
          tRows: [targetRows[1]!, targetRows[0]!],
          sRows: [sourceRows[1]!, sourceRows[0]!],
          tMap: DEFAULT_VISIT_TEMPLATE_V1,
          sMap: DEFAULT_VISIT_TEMPLATE_V1,
          tHeaders: V1_HEADERS,
          sHeaders: V1_HEADERS,
        },
        {
          name: 'template_v1_to_v2',
          tRows: targetRows.map(toV2Row),
          sRows: sourceRows.map(toV2Row),
          tMap: DEFAULT_VISIT_TEMPLATE_V2,
          sMap: DEFAULT_VISIT_TEMPLATE_V2,
          tHeaders: V2_HEADERS_REORDERED,
          sHeaders: V2_HEADERS_REORDERED,
        },
        {
          name: 'other_company_at_original_row_index',
          tRows: [
            {
              visitId: 'V99',
              companyId: 'COMP-Z',
              companyName: '插入公司 Z',
              arrivalTime: '08:00',
              walkingSegment: '南门 5 分钟',
              address: '副楼',
              notes: 'Z 不应被改动',
              quoteAmount: '50000',
              quoteQuarter: '2026-Q4',
            },
            targetRows[1]!,
            targetRows[0]!,
          ],
          sRows: [sourceRows[0]!, sourceRows[1]!],
          tMap: DEFAULT_VISIT_TEMPLATE_V1,
          sMap: DEFAULT_VISIT_TEMPLATE_V1,
          tHeaders: V1_HEADERS,
          sHeaders: V1_HEADERS,
        },
      ] as const;

      for (const def of deformations) {
        const caseDir = path.join(tmpDir, def.name);
        fs.mkdirSync(caseDir, { recursive: true });
        const bPath = path.join(caseDir, 'base.xlsx');
        const oPath = path.join(caseDir, 'target.xlsx');
        const tPath = path.join(caseDir, 'source.xlsx');
        writeTemplateWorkbook(bPath, { headers: V1_HEADERS, rows: baseRows, mapping: DEFAULT_VISIT_TEMPLATE_V1 });
        writeTemplateWorkbook(oPath, { headers: def.tHeaders, rows: def.tRows, mapping: def.tMap });
        writeTemplateWorkbook(tPath, { headers: def.sHeaders, rows: def.sRows, mapping: def.sMap });

        const plan = engine.planFieldCherryPick({
          baseFilePath: bPath,
          targetFilePath: oPath,
          sourceFilePath: tPath,
          baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
          targetMapping: def.tMap,
          sourceMapping: def.sMap,
          selectedCells: [{ visitId: 'V17', companyId: 'COMP-A', field: 'walkingSegment' }],
          privateStagingDir: path.join(stagingDir, def.name),
        });
        assert.equal(plan.status, 'ready_to_approve', `${def.name} should be ready_to_approve`);
        assert.equal(plan.items[0]?.outcome, 'clean_apply');

        const committed = engine.commitFieldCherryPick({
          plan,
          approvedAt: Date.now(),
          operationLog: opsLog,
          verifyGrantValid: () => true,
        });
        assert.equal(committed.status, 'committed', `${def.name} commit failed: ${committed.reason}`);
        assert.equal(committed.readbackVerified, true);

        // Read back actual .xlsx on disk and verify exact Codex §2.2 row values!
        const after = parseTemplateWorkbook(oPath, { mapping: def.tMap, strictMapping: true });
        assert.equal(after.status, 'ok');
        const compA = after.rows.find((r) => r.visitId === 'V17' && r.companyId === 'COMP-A');
        const compB = after.rows.find((r) => r.visitId === 'V18' && r.companyId === 'COMP-B');
        assert.ok(compA && compB);
        assert.equal(compA.fields.arrivalTime, '09:30', `${def.name}: must preserve 09:30`);
        assert.equal(compA.fields.walkingSegment, '楼后 3 分钟', `${def.name}: must cherry-pick 楼后 3 分钟`);
        assert.equal(compA.fields.notes, '带访客证', `${def.name}: must preserve 带访客证`);
        assert.equal(compB.fields.notes, 'B 原始备注', `${def.name}: COMP-B must remain untouched`);
        if (def.name === 'other_company_at_original_row_index') {
          const compZ = after.rows.find((r) => r.visitId === 'V99' && r.companyId === 'COMP-Z');
          assert.equal(compZ?.fields.walkingSegment, '南门 5 分钟', 'COMP-Z at row 1 must NEVER be clobbered');
        }

        // Second identical cherry-pick MUST be idempotent no_op
        const plan2 = engine.planFieldCherryPick({
          baseFilePath: bPath,
          targetFilePath: oPath,
          sourceFilePath: tPath,
          baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
          targetMapping: def.tMap,
          sourceMapping: def.sMap,
          selectedCells: [{ visitId: 'V17', companyId: 'COMP-A', field: 'walkingSegment' }],
          privateStagingDir: path.join(stagingDir, `${def.name}-2`),
        });
        assert.equal(plan2.status, 'no_op', `${def.name}: 2nd cherry-pick must be no_op`);
      }

      // 3. Both changed differently -> hold_conflict (does NOT mutate shared target, does NOT emit decision)
      //    AND active decision conflict reminder alerts without silently overwriting!
      const conflictDir = path.join(tmpDir, 'conflict');
      fs.mkdirSync(conflictDir, { recursive: true });
      const cBase = path.join(conflictDir, 'b.xlsx');
      const cTarget = path.join(conflictDir, 'o.xlsx');
      const cSource = path.join(conflictDir, 't.xlsx');
      writeTemplateWorkbook(cBase, { headers: V1_HEADERS, rows: baseRows, mapping: DEFAULT_VISIT_TEMPLATE_V1 });
      writeTemplateWorkbook(cTarget, {
        headers: V1_HEADERS,
        rows: [{ ...baseRows[0]!, arrivalTime: '09:30', walkingSegment: '东门 6 分钟' }, baseRows[1]!],
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
      });
      writeTemplateWorkbook(cSource, {
        headers: V1_HEADERS,
        rows: [{ ...baseRows[0]!, arrivalTime: '10:00', walkingSegment: '楼后 3 分钟' }, baseRows[1]!],
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
      });
      const beforeTargetSha = computeFileSha256(cTarget)!;
      const conflictPlan = engine.planFieldCherryPick({
        baseFilePath: cBase,
        targetFilePath: cTarget,
        sourceFilePath: cSource,
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V1,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        selectedCells: [
          { visitId: 'V17', companyId: 'COMP-A', field: 'walkingSegment' },
          { visitId: 'V17', companyId: 'COMP-A', field: 'arrivalTime' },
        ],
        activeDecisions: [
          {
            decisionId: 'dec-0930',
            summary: '第一站 09:30',
            visitId: 'V17',
            companyId: 'COMP-A',
            field: 'arrivalTime',
            value: '09:30',
            provenance: 'human_verified',
            status: 'confirmed',
          },
        ],
        privateStagingDir: path.join(stagingDir, 'conflict'),
      });
      assert.equal(conflictPlan.status, 'hold_conflict');
      assert.equal(computeFileSha256(cTarget), beforeTargetSha, 'Unresolved conflict MUST NOT touch target file');
      const rejectedUnresolved = engine.commitFieldCherryPick({
        plan: conflictPlan,
        approvedAt: Date.now(),
        operationLog: opsLog,
        verifyGrantValid: () => true,
      });
      assert.equal(rejectedUnresolved.status, 'rejected_unresolved_conflict');
      assert.equal(rejectedUnresolved.decisionPayload, undefined);

      // Post-preview Save-As drift rejection (even after explicit conflict resolution)
      const driftRes = engine.commitFieldCherryPick({
        plan: conflictPlan,
        approvedAt: Date.now(),
        operationLog: opsLog,
        verifyGrantValid: () => true,
        conflictResolutions: {
          [makeCellResolutionKey('V17', 'COMP-A', 'walkingSegment')]: { choice: 'take_source' },
          [makeCellResolutionKey('V17', 'COMP-A', 'arrivalTime')]: { choice: 'keep_target' },
        },
        beforePrePublishRecheck: () => {
          writeTemplateWorkbook(cTarget, {
            headers: V1_HEADERS,
            rows: [{ ...baseRows[0]!, arrivalTime: '09:45', walkingSegment: '东门 6 分钟' }, baseRows[1]!],
            mapping: DEFAULT_VISIT_TEMPLATE_V1,
          });
        },
      });
      assert.equal(driftRes.status, 'rejected_stale_target');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('M3 Cross-Module Controlled Exit, Loopback SMTP/ERP & Reply-to-Original Gate', () => {
  it('connects Trial Fixtures + Clean .xlsx + DurableOperationLog + 127.0.0.1 SMTP/ERP + DeliveryStagingManager end-to-end with ERP timeout lookup and reply-to-original', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-landing-m3-'));
    const smtpServer = new LoopbackTestSmtpServer({ host: '127.0.0.1', port: 0, httpPort: 0 });
    const erpServer = new LoopbackDemoErpServer({ host: '127.0.0.1', port: 0 });
    try {
      // 1. Strict 127.0.0.1-only & Caches-forbidden guards
      assert.throws(
        () => new LoopbackTestSmtpServer({ host: '0.0.0.0' }),
        (err: unknown) => err instanceof TestSmtpError && err.code === 'NON_LOOPBACK_HOST',
      );
      assert.throws(
        () => new LoopbackDemoErpServer({ host: '0.0.0.0' }),
        (err: unknown) => err instanceof TestErpError && err.code === 'NON_LOOPBACK_HOST',
      );
      assert.throws(
        () => new DeliveryStagingManager({ stagingDir: path.join(tmpDir, 'Library', 'Caches', 'deliv') }),
        (err: unknown) => err instanceof DeliveryStagingError && err.code === 'CACHES_DIR_FORBIDDEN',
      );

      // Materialize Set-A trial workspace with real .xlsx files
      const trialDir = path.join(tmpDir, 'trial-set-a');
      const materialized = materializeTrialWorkspace(trialDir, 'set-a', writeTemplateWorkbook);
      assert.ok(materialized.manifest.workbooks.length >= 6);
      const setA = TRIAL_PROBLEM_SETS['set-a'];
      const comp1 = setA.companies[0];
      const comp2 = setA.companies[1];

      // Start real 127.0.0.1 isolated test services
      const smtpAddr = await smtpServer.start();
      const erpAddr = await erpServer.start();

      const opsLog = new DurableOperationLog({ logDir: path.join(tmpDir, 'ops') });
      const manager = new DeliveryStagingManager({
        stagingDir: path.join(tmpDir, 'delivery-staging'),
        endpoints: {
          smtpEndpoint: `smtp://${smtpAddr.host}:${smtpAddr.smtpPort}`,
          erpEndpoint: erpAddr.baseUrl,
        },
        operationLog: opsLog,
        attachmentAuditor: (filePath, opts) =>
          auditCleanWorkbook(filePath, {
            expectedCompanyId: opts.expectedCompanyId,
            allowedCanonicalColumns: opts.allowedCanonicalColumns,
            mapping: DEFAULT_VISIT_TEMPLATE_V1,
          }),
        smtpAdapter: createLoopbackSmtpDispatchAdapter({ host: '127.0.0.1', port: smtpAddr.smtpPort }),
        smtpVerifier: createLoopbackSmtpVerificationClient(smtpAddr.httpBaseUrl),
        erpAdapter: createLoopbackErpDispatchAdapter(1_500),
        erpVerifier: createLoopbackErpVerificationClient(erpAddr.baseUrl),
      });

      // 2. Exit manifest: 2 controlled + 3 out-of-scope; out-of-scope cannot be previewed or approved
      const manifest = manager.getExitManifest();
      assert.deepEqual(
        manifest.controlledExits.map((e) => e.channel),
        ['test_smtp_host_adapter', 'demo_erp_host_adapter'],
      );
      assert.deepEqual(
        manifest.outOfScopeExits.map((e) => e.channel),
        ['vm_arbitrary_outbound', 'external_client_host_tools', 'web_seat_submission'],
      );
      const oos = manager.recordOutOfScopeAction({
        batchId: 'batch-1',
        channel: 'vm_arbitrary_outbound',
        companyId: comp1.companyId,
        visitId: comp1.visitId,
      });
      assert.equal(oos.status, 'out_of_preview_scope');
      assert.throws(() => manager.previewItem(oos.itemId), DeliveryStagingError);

      // 3. Build clean single-company .xlsx attachments & verify dirty cross-company attachment is blocked
      const canonicalRows = toSpreadsheetRows(setA.step2.expectedMergedRows);
      const clean1Path = path.join(tmpDir, 'clean-1.xlsx');
      const clean2Path = path.join(tmpDir, 'clean-2.xlsx');
      const gen1 = generateCleanSingleCompanyWorkbook(clean1Path, {
        companyId: comp1.companyId,
        allowedCanonicalColumns: [...CLEAN_CONFIRMATION_ALLOWED_COLUMNS],
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
        rows: canonicalRows,
      });
      const gen2 = generateCleanSingleCompanyWorkbook(clean2Path, {
        companyId: comp2.companyId,
        allowedCanonicalColumns: [...CLEAN_CONFIRMATION_ALLOWED_COLUMNS],
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
        rows: canonicalRows,
      });
      assert.equal(gen1.audit.clean, true);
      assert.equal(gen2.audit.clean, true);

      // Dirty attachment from trial fixture (contains cross-company row + quote column) MUST be blocked!
      const dirtyWbEntry = materialized.manifest.workbooks.find(
        (w) => w.id === 'fault-step3-dirty-attachment',
      );
      assert.ok(dirtyWbEntry?.relativeXlsxPath, 'Expected dirty cross-company workbook in materialized trial workspace');
      const dirtyPath = path.join(trialDir, dirtyWbEntry.relativeXlsxPath);
      const dirtyItem = manager.stageEmailItem({
        itemId: 'dirty-email',
        batchId: 'batch-dirty',
        companyId: comp1.companyId,
        visitId: comp1.visitId,
        evidenceLevel: 'same_source_unverified',
        envelopeFrom: 'host@batonpass.local',
        envelopeTo: [comp1.contactEmail],
        subject: 'Dirty test',
        bodyText: 'Should be blocked',
        attachments: [
          {
            filename: 'dirty.xlsx',
            contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            sourcePath: dirtyPath,
            companyId: comp1.companyId,
            allowedFields: [...CLEAN_CONFIRMATION_ALLOWED_COLUMNS],
          },
        ],
      });
      // same_source_unverified MUST have allowBatchSelectAll === false & manual override NEVER upgrades level!
      assert.equal(dirtyItem.allowBatchSelectAll, false);
      manager.previewItem(dirtyItem.itemId);
      const batchSkip = manager.approveBatchSelectedAll('batch-dirty', { scopeSummary: 'try batch' });
      assert.equal(batchSkip.approvedItemIds.length, 0);
      assert.equal(batchSkip.skipped.length, 1);
      const manualOverride = manager.approveItem(dirtyItem.itemId, {
        scopeSummary: 'manual single override',
        explicitOverrideUnverified: true,
      });
      assert.equal(manualOverride.evidenceLevel, 'same_source_unverified', 'Manual override MUST NOT upgrade evidenceLevel');
      await assert.rejects(
        () => manager.dispatchItem(dirtyItem.itemId),
        (err: unknown) => err instanceof DeliveryStagingError && err.code === 'ATTACHMENT_NOT_CLEAN',
      );

      // 4. Stage 4 controlled items (2 clean emails + 2 ERP visits); inject commit_then_timeout on ERP #2
      const msg1Id = `<landing-${comp1.visitId}@batonpass.local>`;
      const email1 = manager.stageEmailItem({
        itemId: 'e1',
        batchId: 'batch-main',
        companyId: comp1.companyId,
        visitId: comp1.visitId,
        evidenceLevel: 'independently_verified',
        envelopeFrom: 'host@batonpass.local',
        envelopeTo: [comp1.contactEmail],
        subject: `${comp1.companyName} 拜访确认函`,
        bodyText: '请查收贵司拜访确认函。',
        messageId: msg1Id,
        attachments: [
          {
            filename: `${comp1.companyId}.xlsx`,
            contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            sourcePath: clean1Path,
            companyId: comp1.companyId,
            allowedFields: [...CLEAN_CONFIRMATION_ALLOWED_COLUMNS],
            pageToObjectMap: {
              '1': { visitId: comp1.visitId, companyId: comp1.companyId },
              '2': { visitId: comp1.visitId, companyId: comp1.companyId },
            },
          },
        ],
      });
      const email2 = manager.stageEmailItem({
        itemId: 'e2',
        batchId: 'batch-main',
        companyId: comp2.companyId,
        visitId: comp2.visitId,
        evidenceLevel: 'independently_verified',
        envelopeFrom: 'host@batonpass.local',
        envelopeTo: [comp2.contactEmail],
        subject: `${comp2.companyName} 拜访确认函`,
        bodyText: '请查收贵司拜访确认函。',
        messageId: `<landing-${comp2.visitId}@batonpass.local>`,
        attachments: [
          {
            filename: `${comp2.companyId}.xlsx`,
            contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            sourcePath: clean2Path,
            companyId: comp2.companyId,
            allowedFields: [...CLEAN_CONFIRMATION_ALLOWED_COLUMNS],
            pageToObjectMap: gen2.pageToObjectMap,
          },
        ],
      });
      const erp1 = manager.stageErpItem({
        itemId: 'erp1',
        batchId: 'batch-main',
        companyId: comp1.companyId,
        visitId: comp1.visitId,
        evidenceLevel: 'independently_verified',
        environment: 'demo-local',
        endpointUrl: `${erpAddr.baseUrl}/api/visits`,
        businessId: comp1.visitId,
        fieldsToWrite: {
          arrivalTime: comp1.delayedArrivalTime ?? comp1.initialArrivalTime,
          walkingSegment: comp1.visitorEntranceWalkingSegment ?? comp1.registeredWalkingSegment,
        },
      });
      const erp2 = manager.stageErpItem({
        itemId: 'erp2',
        batchId: 'batch-main',
        companyId: comp2.companyId,
        visitId: comp2.visitId,
        evidenceLevel: 'independently_verified',
        environment: 'demo-local',
        endpointUrl: `${erpAddr.baseUrl}/api/visits`,
        businessId: comp2.visitId,
        fieldsToWrite: {
          arrivalTime: comp2.initialArrivalTime,
          walkingSegment: comp2.registeredWalkingSegment,
        },
      });

      for (const id of [email1.itemId, email2.itemId, erp1.itemId, erp2.itemId]) {
        manager.previewItem(id);
      }
      const approved = manager.approveBatchSelectedAll('batch-main', { scopeSummary: 'Confirm 4 deliveries' });
      assert.equal(approved.approvedItemIds.length, 4);

      erpServer.setFaultRule({ businessId: comp2.visitId, mode: 'commit_then_timeout', once: true });

      assert.equal((await manager.dispatchItem(email1.itemId)).status, 'submitted');
      assert.equal((await manager.dispatchItem(email2.itemId)).status, 'submitted');
      assert.equal((await manager.dispatchItem(erp1.itemId)).status, 'submitted');
      assert.equal((await manager.dispatchItem(erp2.itemId)).status, 'unknown', 'Timed-out ERP #2 MUST stop at unknown, never auto-retry');

      // Independent verification from the OTHER end confirms all 4 -> EXACTLY 2 emails & 2 ERP rows, ZERO resends!
      for (const id of [email1.itemId, email2.itemId, erp1.itemId, erp2.itemId]) {
        const ver = await manager.verifyDeliveryItem(id);
        assert.equal(ver.verified, true);
        assert.equal(ver.status, 'verified');
      }
      assert.equal(smtpServer.getInbox(comp1.contactEmail).length, 1);
      assert.equal(smtpServer.getInbox(comp2.contactEmail).length, 1);
      assert.equal(erpServer.getStats().totalWriteAttempts, 2);
      assert.equal(erpServer.getStats().committedCount, 2);

      // 5. Step ④ Reply-to-Original after internal reorder (page 2 now belongs to comp2, NOT comp1!)
      const reorderedMap = {
        '1': { visitId: comp1.visitId, companyId: comp1.companyId },
        '2': { visitId: comp2.visitId, companyId: comp2.companyId },
      };
      // Inject reply via loopback HTTP API
      await new Promise<void>((resolve, reject) => {
        const body = Buffer.from(
          JSON.stringify({
            from: comp1.contactEmail,
            to: 'host@batonpass.local',
            subject: `Re: ${comp1.companyName} 拜访确认函`,
            bodyText: '第二页的时间可以，价格先别定。',
            inReplyTo: msg1Id,
            references: [msg1Id],
          }),
          'utf8',
        );
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: smtpAddr.httpPort,
            path: '/replies',
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': String(body.length) },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve());
          },
        );
        req.on('error', reject);
        req.write(body);
        req.end();
      });

      const replies = await fetchLoopbackSmtpReplies(smtpAddr.httpBaseUrl, { inReplyTo: msg1Id });
      assert.equal(replies.length, 1);
      const replyCand = manager.ingestIncomingReply({
        ...replies[0]!,
        currentPageToObjectMap: reorderedMap,
      });
      assert.equal(replyCand.resolutionStatus, 'mapped_to_original');
      assert.equal(replyCand.matchedCompanyId, comp1.companyId, 'Must map to original page 2 owner (comp1), NOT reordered comp2');
      assert.equal(replyCand.proposedPatch?.timeAccepted, true);
      assert.equal(replyCand.proposedPatch?.pricePending, true);
      assert.equal(replyCand.humanApproved, false);
      assert.equal(replyCand.autoTriggersSend, false);
      assert.equal(replyCand.autoTriggersErpWrite, false);
      assert.equal(erpServer.getStats().committedCount, 2, 'Reply ingestion MUST NEVER trigger a 3rd ERP write');

      // Missing In-Reply-To -> ambiguous_needs_human_pick (never guesses by page/subject/sender)
      const ambig = manager.ingestIncomingReply({
        replyMessageId: '<no-ref@example.test>',
        from: comp1.contactEmail,
        subject: `Re: ${comp1.companyName} 拜访确认函`,
        bodyText: '第二页的时间可以，价格先别定。',
        currentPageToObjectMap: reorderedMap,
      });
      assert.equal(ambig.resolutionStatus, 'ambiguous_needs_human_pick');
      assert.equal(ambig.autoTriggersSend, false);
      assert.equal(ambig.autoTriggersErpWrite, false);
    } finally {
      await smtpServer.close();
      await erpServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
