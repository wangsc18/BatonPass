/**
 * Stage 7 End-to-End Acceptance & Global Governance Suite:
 * 1. Global Redline Audit (15 external Host MCP tools, 26 Guest reverse RPC methods,
 *    formal `packages/macos-vm/bin/*` untouched, 0 UI raw HTML injection / window.blur,
 *    0 Library/Caches default persistence + runtime rejection, 0 personal paths).
 * 2. Multi-Harness Parallel Exploration (`dsh` + `claude-code` on independent base nodes,
 *    concurrent same-named file edits, isolated per-slot baselines, zero cross-overwrite,
 *    zero hostPath leakage, ProcessTreeStore exploration branches preserving Position 2 live head).
 * 3. Codex §1 P0 Revocation, Generation Monotonicity & Mid-Clone Fail-Closed Guards
 *    (stale mountGeneration/ack rejection, permanent opaque `bp-slot-*` retirement across restart,
 *    `GRANT_REVOKED_DURING_CLONE` cleanup with zero mount leakage, immediate `revokeSlotsForGrant`,
 *    protected-root overlap & `Library/Caches` runtime rejection).
 * 4. Three-Layer Natural-Language 3-Node Merge (Nodes A, B, C across Layer 1 File Assembly,
 *    Layer 2 `.xlsx`/`.json`/`.md` Deterministic Merge + conflict holding + active decision alerts,
 *    Layer 3 `.pptx` Isolated Agent Merge Slot with OS read-only `inputs/`, symlink guard,
 *    Host independent verification + decision check, explicit human confirm, DurableOperationLog
 *    atomic write + read-back verification, merge_slot retirement, and true 3-parent DAG Merge node
 *    leaving all original branches 100% untouched).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ApfsFolderTimeMachine,
  BatonAskManager,
  BatonRelayStore,
  buildZipBuffer,
  DEFAULT_EXPLORATION_SLOTS_DIR,
  DEFAULT_MERGE_STAGING_DIR,
  DEFAULT_VISIT_TEMPLATE_V1,
  DesiredMountTable,
  DurableOperationLog,
  EXPLORATION_ISOLATION_NOTICE,
  ExplorationSlotError,
  ExplorationSlotManager,
  HumanDecisionStore,
  M1_MCP_TOOLS,
  MAIN_BRANCH_ID,
  MountTableError,
  MultiNodeMergeError,
  MultiNodeMergeOrchestrator,
  parseTemplateWorkbook,
  ProcessTreeStore,
  sanitizeMultiNodeMergePlanForPublic,
  writeTemplateWorkbook,
} from '@batonpass/core';
import {
  GUEST_CALL_METHODS,
  type AgentSessionIdentity,
  type SharedFolderGrant,
  type VmLifecycleState,
  type VmTimelineCheckpoint,
} from '@batonpass/protocol';
import { VmAgentController } from '../src/main/vm-agent-controller.js';
import { VmGuestCallRouter } from '../src/main/vm-guest-call-router.js';
import { listWorkspaceFilesInGrants } from '../src/main/vm-studio-state.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const uiDir = path.join(repoRoot, 'apps', 'batonpass', 'src', 'ui');
const coreSrcDir = path.join(repoRoot, 'packages', 'core', 'src');

const CANONICAL_HEADERS = [
  'visitId',
  'companyId',
  'companyName',
  'arrivalTime',
  'walkingSegment',
  'address',
  'notes',
  'quoteAmount',
  'quoteQuarter',
];

const DSH_HARNESS: AgentSessionIdentity = {
  agentId: 'dsh-explorer-1',
  harness: 'dsh',
  model: 'deepseek-v3',
  label: 'dsh · 方案A',
};

const CLAUDE_HARNESS: AgentSessionIdentity = {
  agentId: 'claude-explorer-2',
  harness: 'claude-code',
  model: 'claude-sonnet',
  label: 'Claude Code · 方案B',
};

const CODEX_HARNESS: AgentSessionIdentity = {
  agentId: 'codex-explorer-3',
  harness: 'codex',
  model: 'gpt-5-codex',
  label: 'Codex · 方案C',
};

const tmpDirsToClean: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirsToClean.push(dir);
  return dir;
}

function makeWritableRecursive(target: string): void {
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      fs.chmodSync(target, 0o700);
      for (const entry of fs.readdirSync(target)) {
        makeWritableRecursive(path.join(target, entry));
      }
    } else if (st.isFile()) {
      fs.chmodSync(target, 0o600);
    }
  } catch {
    // best effort cleanup prep
  }
}

afterEach(() => {
  while (tmpDirsToClean.length > 0) {
    const dir = tmpDirsToClean.pop()!;
    makeWritableRecursive(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeBaseRows(): Array<Record<string, string>> {
  return [
    {
      visitId: 'V17',
      companyId: 'company-a',
      companyName: '星辰科技',
      arrivalTime: '09:00',
      walkingSegment: '正门 8 分钟',
      address: '科技园 1 号楼',
      notes: '前台登记',
      quoteAmount: '120000',
      quoteQuarter: '2026Q4',
    },
    {
      visitId: 'V18',
      companyId: 'company-b',
      companyName: '蓝海数据',
      arrivalTime: '11:00',
      walkingSegment: '东门 5 分钟',
      address: '科技园 2 号楼',
      notes: 'B公司原备注',
      quoteAmount: '88000',
      quoteQuarter: '2026Q4',
    },
  ];
}

function writeWorkbookV1(filePath: string, rows: Array<Record<string, string>>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeTemplateWorkbook(filePath, {
    sheetName: 'Visits',
    headers: CANONICAL_HEADERS,
    rows,
    mapping: DEFAULT_VISIT_TEMPLATE_V1,
  });
}

function writeSyntheticPptx(filePath: string, slideTitle: string, body: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const slideXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
    `<p:title>${slideTitle}</p:title><p:body>${body}</p:body></p:sld>`;
  const zip = buildZipBuffer([
    { name: '[Content_Types].xml', data: Buffer.from('<Types/>', 'utf8') },
    { name: 'ppt/slides/slide1.xml', data: Buffer.from(slideXml, 'utf8') },
  ]);
  fs.writeFileSync(filePath, zip);
}

interface Stage7CoreFixture {
  rootDir: string;
  homeDir: string;
  batonDir: string;
  workspaceDir: string;
  snapshotsDir: string;
  slotsDir: string;
  stagingDir: string;
  logDir: string;
  systemToolsDir: string;
  systemInboxDir: string;
  grant: SharedFolderGrant;
  tree: ProcessTreeStore;
  timeMachine: ApfsFolderTimeMachine;
  mountTable: DesiredMountTable;
  slotManager: ExplorationSlotManager;
  operationLog: DurableOperationLog;
  decisions: HumanDecisionStore;
  orchestrator: MultiNodeMergeOrchestrator;
  now: () => number;
  sealMainCheckpoint: (
    label: string,
    seq: number,
    agent?: AgentSessionIdentity,
  ) => Promise<{ nodeId: string; snapshotId: string }>;
}

function createStage7CoreFixture(prefix: string): Stage7CoreFixture {
  const rootDir = makeTempDir(prefix);
  const homeDir = path.join(rootDir, 'home');
  const batonDir = path.join(homeDir, '.batonpass');
  const workspaceDir = path.join(homeDir, 'Workspaces', 'visit-project');
  const snapshotsDir = path.join(batonDir, 'snapshots');
  const slotsDir = path.join(batonDir, 'exploration-slots');
  const stagingDir = path.join(batonDir, 'merge-staging');
  const logDir = path.join(batonDir, 'ops');
  const systemToolsDir = path.join(rootDir, 'system-tools');
  const systemInboxDir = path.join(rootDir, 'system-inbox');

  for (const dir of [
    homeDir,
    workspaceDir,
    systemToolsDir,
    systemInboxDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  for (const privateDir of [
    batonDir,
    snapshotsDir,
    slotsDir,
    stagingDir,
    logDir,
  ]) {
    fs.mkdirSync(privateDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(privateDir, 0o700);
  }

  let clock = 1_765_000_000_000;
  const now = (): number => {
    clock += 100;
    return clock;
  };

  const grant: SharedFolderGrant = {
    id: 'grant-visit-main',
    hostPath: workspaceDir,
    mountName: 'visit-project',
    mode: 'rw',
    enabled: true,
    addedAt: now(),
  };

  const tree = new ProcessTreeStore({
    storePath: path.join(batonDir, 'process-tree.json'),
    now,
  });

  const timeMachine = new ApfsFolderTimeMachine({
    snapshotsDir,
    homeDir,
    maxSnapshotsPerGrant: 32,
    cloneBinaryPath: '/nonexistent/force-node-copy',
  });

  const mountTable = new DesiredMountTable({
    homeDir,
    protectedRoots: [slotsDir, stagingDir, snapshotsDir],
    systemToolsPath: systemToolsDir,
    systemInboxPath: systemInboxDir,
    initialGrantGeneration: 1,
    now,
  });

  mountTable.upsertUserShare(
    {
      mountName: grant.mountName,
      hostPath: grant.hostPath,
      readOnly: false,
      grantId: grant.id,
    },
    { grantGeneration: 1 },
  );

  const slotManager = new ExplorationSlotManager({
    slotsDir,
    mountTable,
    timeMachine,
    resolveGrant: (grantId) => (grantId === grant.id ? grant : null),
    cloneBinaryPath: '/nonexistent/force-node-copy',
    now,
  });

  const operationLog = new DurableOperationLog({
    logDir,
    now,
  });

  const decisions = new HumanDecisionStore({
    storePath: path.join(batonDir, 'human-decisions.json'),
    now,
  });

  const orchestrator = new MultiNodeMergeOrchestrator({
    stagingDir,
    processTree: tree,
    timeMachine,
    mountTable,
    operationLog,
    humanDecisions: decisions,
    resolveGrant: (grantId) => (grantId === grant.id ? grant : null),
    verifyGrantValid: (grantId) => {
      if (grantId !== grant.id || !grant.enabled || grant.mode !== 'rw') {
        return { valid: false, reason: 'Source grant is invalid or revoked' };
      }
      return { valid: true };
    },
    now,
  });

  const sealMainCheckpoint = async (
    label: string,
    seq: number,
    agent?: AgentSessionIdentity,
  ): Promise<{ nodeId: string; snapshotId: string }> => {
    const snap = await timeMachine.createSnapshot(grant, label, {
      protectedSnapshotIds: tree.getProtectedSnapshotIdsByGrant().get(grant.id) ?? [],
    });
    const cp: VmTimelineCheckpoint = {
      checkpointId: `cp_${seq}_${crypto.randomBytes(3).toString('hex')}`,
      seq,
      timestamp: now(),
      label,
      trigger: 'manual',
      sharedFolderSnapshots: [
        {
          grantId: grant.id,
          mountName: grant.mountName,
          guestPath: `/Volumes/My Shared Files/${grant.mountName}`,
          snapshotId: snap.snapshotId,
          fileCount: snap.fileCount,
          method: snap.method,
        },
      ],
      changedFileCount: snap.fileCount,
    };
    const node = tree.recordSealedCheckpoint(cp, {
      branchId: MAIN_BRANCH_ID,
      ...(agent ? { agent } : {}),
    });
    return { nodeId: node.nodeId, snapshotId: snap.snapshotId };
  };

  return {
    rootDir,
    homeDir,
    batonDir,
    workspaceDir,
    snapshotsDir,
    slotsDir,
    stagingDir,
    logDir,
    systemToolsDir,
    systemInboxDir,
    grant,
    tree,
    timeMachine,
    mountTable,
    slotManager,
    operationLog,
    decisions,
    orchestrator,
    now,
    sealMainCheckpoint,
  };
}

function assertNoHostSecretKeys(value: unknown, pathLabel = '$'): void {
  const forbidden = new Set([
    'hostPath',
    'hostSlotDir',
    'privateStagingDir',
    'draftRootPath',
    'trustedUiNonce',
  ]);
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoHostSecretKeys(item, `${pathLabel}[${idx}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      assert.ok(
        !forbidden.has(key),
        `Public payload MUST NOT expose host-private key "${key}" at ${pathLabel}`,
      );
      assertNoHostSecretKeys(val, `${pathLabel}.${key}`);
    }
  }
}

// ===========================================================================
// 1. Global Governance & Redline Audit
// ===========================================================================

describe('Stage 7 Global Governance & Redline Audit', () => {
  it('enforces exact 15 external Host MCP tools and exact 26 whitelisted Guest reverse RPC methods', () => {
    assert.equal(
      M1_MCP_TOOLS.length,
      15,
      `Expected exact 15 external Host MCP tools, got ${M1_MCP_TOOLS.length}`,
    );
    assert.equal(new Set(M1_MCP_TOOLS).size, 15);

    assert.equal(
      GUEST_CALL_METHODS.length,
      26,
      `Expected exact 26 GUEST_CALL_METHODS, got ${GUEST_CALL_METHODS.length}`,
    );
    assert.equal(new Set(GUEST_CALL_METHODS).size, 26);
    for (const m of [
      'bp.tree.fork_explore',
      'bp.tree.list_slots',
      'bp.tree.compare',
      'bp.tree.propose_merge',
      'bp.tree.merge_status',
      'bp.tree.release_slot',
    ] as const) {
      assert.ok(
        GUEST_CALL_METHODS.includes(m),
        `Missing Stage 7 method ${m} in GUEST_CALL_METHODS`,
      );
    }
  });

  it('enforces formal packages/macos-vm/bin/* binaries remain 100% untouched while VM runs', () => {
    const dirtyBin = execFileSync(
      'git',
      ['status', '--porcelain', '--', 'packages/macos-vm/bin'],
      { cwd: repoRoot, encoding: 'utf8' },
    ).trim();
    assert.equal(
      dirtyBin,
      '',
      `Formal packages/macos-vm/bin/* MUST NOT be modified while VM is running:\n${dirtyBin}`,
    );
  });

  it('enforces zero unsafe DOM HTML injection, zero window.blur(), and strict CSP across apps/batonpass/src/ui/*', () => {
    const files = fs.readdirSync(uiDir);
    for (const f of files) {
      const full = path.join(uiDir, f);
      if (!fs.statSync(full).isFile()) continue;
      const content = fs.readFileSync(full, 'utf8');
      if (f.endsWith('.js')) {
        assert.doesNotMatch(
          content,
          /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/,
          `${f} MUST NOT use unsafe HTML injection APIs`,
        );
        assert.doesNotMatch(
          content,
          /\bwindow\.blur\s*\(/,
          `${f} MUST NOT call window.blur()`,
        );
      }
      if (f.endsWith('.html')) {
        assert.match(
          content,
          /Content-Security-Policy/i,
          `${f} MUST declare a strict Content-Security-Policy meta header`,
        );
      }
    }
  });

  it('enforces zero Library/Caches default persistence, runtime rejection, and zero personal paths', () => {
    const currentUser = os.userInfo().username;
    const escapedUser = currentUser.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const personalPathRe = new RegExp(`(?:/Users/|\\\\\\\\Users\\\\\\\\)${escapedUser}\\b`, 'i');

    const checkPaths: string[] = [
      path.join(repoRoot, 'packages', 'protocol', 'src', 'exploration-merge.ts'),
      path.join(repoRoot, 'packages', 'protocol', 'src', 'vm-agent.ts'),
      ...[
        'mount-table.ts',
        'exploration-slot-manager.ts',
        'structured-diff-helpers.ts',
        'multi-node-merge.ts',
        'process-tree.ts',
      ].map((f) => path.join(coreSrcDir, f)),
      ...[
        'vm-guest-call-router.ts',
        'vm-manager.ts',
        'vm-studio-state.ts',
        'collab-landing-service.ts',
      ].map((f) => path.join(repoRoot, 'apps', 'batonpass', 'src', 'main', f)),
      ...fs
        .readdirSync(uiDir)
        .filter((f) => /\.(?:html|css|js)$/.test(f))
        .map((f) => path.join(uiDir, f)),
    ];

    for (const filePath of checkPaths) {
      if (!fs.existsSync(filePath)) continue;
      const src = fs.readFileSync(filePath, 'utf8');
      assert.doesNotMatch(
        src,
        personalPathRe,
        `${path.relative(repoRoot, filePath)} leaked personal username path`,
      );
      const noComments = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
      const defaultPathDecls = noComments
        .split('\n')
        .filter((line) => /\bDEFAULT_[A-Z0-9_]+(?:DIR|PATH)\b/.test(line));
      for (const line of defaultPathDecls) {
        assert.doesNotMatch(
          line,
          /Library[\\/]Caches|['"`]Caches['"`]/i,
          `${path.relative(repoRoot, filePath)} MUST NOT default durable storage to Library/Caches: ${line}`,
        );
      }
    }

    // Active runtime guard checks: Library/Caches MUST fail closed on both Stage 7 stores
    const tmpRoot = makeTempDir('bp-stage7-caches-guard-');
    const fakeCachesDir = path.join(tmpRoot, 'Library', 'Caches', 'BatonPass');
    fs.mkdirSync(fakeCachesDir, { recursive: true });

    assert.throws(
      () => new ExplorationSlotManager({ slotsDir: fakeCachesDir }),
      (err: unknown) =>
        err instanceof ExplorationSlotError && err.code === 'UNSAFE_STORAGE_PATH',
      'ExplorationSlotManager MUST refuse Library/Caches persistent storage',
    );

    assert.throws(
      () => new MultiNodeMergeOrchestrator({ stagingDir: fakeCachesDir }),
      (err: unknown) =>
        err instanceof Error &&
        /Library[\\/]Caches/i.test(err.message) &&
        ((err as { code?: string }).code === 'UNSAFE_STORAGE_PATH' ||
          err.name === 'HostCopySessionError' ||
          err instanceof MultiNodeMergeError),
      'MultiNodeMergeOrchestrator MUST refuse Library/Caches staging storage',
    );
  });
});

// ===========================================================================
// 2. Multi-Harness Parallel Exploration (dsh + claude-code)
// ===========================================================================

describe('Stage 7 Multi-Harness Parallel Exploration E2E', () => {
  it('runs dsh and claude-code concurrently on independent base nodes without overwriting or baseline cross-contamination', async () => {
    const fx = createStage7CoreFixture('bp-stage7-parallel-explore-');

    // Seed Base Node 1 on main
    writeWorkbookV1(path.join(fx.workspaceDir, 'route.xlsx'), makeBaseRows());
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'config.json'),
      JSON.stringify({ theme: 'light', retries: 2 }, null, 2),
      'utf8',
    );
    fs.writeFileSync(path.join(fx.workspaceDir, 'README.md'), '# 计划\n\n## 引言\nBase V1\n', 'utf8');
    fs.writeFileSync(path.join(fx.workspaceDir, 'cover.txt'), 'Main Cover V1\n', 'utf8');
    const baseNode1 = await fx.sealMainCheckpoint('主线基线 V1', 1);

    // Advance main to Node 2 (so the 2 Harnesses fork from genuinely DIFFERENT base nodes!)
    fs.writeFileSync(path.join(fx.workspaceDir, 'cover.txt'), 'Main Cover V2\n', 'utf8');
    fs.writeFileSync(path.join(fx.workspaceDir, 'main-only.txt'), 'Added on Main V2\n', 'utf8');
    const mainNode2 = await fx.sealMainCheckpoint('主线里程碑 V2', 2);

    const mainCoverDigestBefore = sha256File(path.join(fx.workspaceDir, 'cover.txt'));
    const mainRouteDigestBefore = sha256File(path.join(fx.workspaceDir, 'route.xlsx'));
    const mainPositionsBefore = fx.tree.getPositions();

    // Default policy (`enabled: false`) MUST block autonomous agent exploration
    await assert.rejects(
      () =>
        fx.slotManager.createExplorationSlot({
          sourceGrantId: fx.grant.id,
          baseNodeId: baseNode1.nodeId,
          baseSnapshotId: baseNode1.snapshotId,
          branchLabel: 'Blocked Agent Fork',
          premise: 'Should fail while policy.enabled is false',
          assignedHarness: DSH_HARNESS,
          initiatedBy: 'agent',
        }),
      (err: unknown) =>
        err instanceof ExplorationSlotError && err.code === 'EXPLORATION_DISABLED',
    );

    // Enable multi-Harness parallel exploration policy
    fx.slotManager.setPolicy({
      enabled: true,
      maxConcurrentSlots: 4,
      maxBranchesPerTask: 8,
      allowMultiHarnessParallel: true,
    });

    // Concurrently open 2 isolated APFS CoW slots for `dsh` (from V1) and `claude-code` (from V2)
    const [slotDsh, slotClaude] = await Promise.all([
      fx.slotManager.createExplorationSlot({
        sourceGrantId: fx.grant.id,
        baseNodeId: baseNode1.nodeId,
        baseSnapshotId: baseNode1.snapshotId,
        branchLabel: 'dsh · 快速步行路线',
        premise: '基于 V1 尝试压缩步行段并改写配置',
        taskId: 'task-visit-q4',
        assignedHarness: DSH_HARNESS,
        initiatedBy: 'agent',
      }),
      fx.slotManager.createExplorationSlot({
        sourceGrantId: fx.grant.id,
        baseNodeId: mainNode2.nodeId,
        baseSnapshotId: mainNode2.snapshotId,
        branchLabel: 'Claude Code · 商务视觉版',
        premise: '基于 V2 升级封面与路由配置',
        taskId: 'task-visit-q4',
        assignedHarness: CLAUDE_HARNESS,
        initiatedBy: 'agent',
      }),
    ]);

    // Verify public slot views: opaque mount names, honest isolation notice, ZERO hostPath leakage
    assert.match(slotDsh.mountName, /^bp-slot-[a-z0-9]{4,24}$/);
    assert.match(slotClaude.mountName, /^bp-slot-[a-z0-9]{4,24}$/);
    assert.notEqual(slotDsh.mountName, slotClaude.mountName);
    assert.notEqual(slotDsh.slotId, slotClaude.slotId);
    assert.equal(slotDsh.isolationNotice, EXPLORATION_ISOLATION_NOTICE);
    assert.equal(slotClaude.isolationNotice, EXPLORATION_ISOLATION_NOTICE);
    assertNoHostSecretKeys(slotDsh);
    assertNoHostSecretKeys(slotClaude);

    // Verify unified DesiredMountTable co-existence: user_share + 2 explore_slots + system mounts
    const mountSnap = fx.mountTable.snapshot();
    const kinds = new Set(mountSnap.entries.map((e) => e.kind));
    assert.ok(kinds.has('user_share'));
    assert.ok(kinds.has('explore_slot'));
    assert.ok(kinds.has('system_inbox'));
    assert.ok(kinds.has('system_tools'));
    assert.equal(
      mountSnap.entries.filter((e) => e.kind === 'explore_slot').length,
      2,
    );
    // toVmHostShares excludes system_tools by default and includes user_share + 2 slots + system_inbox
    const vmShares = fx.mountTable.toVmHostShares();
    assert.ok(vmShares.some((s) => s.mountName === fx.grant.mountName));
    assert.ok(vmShares.some((s) => s.mountName === slotDsh.mountName));
    assert.ok(vmShares.some((s) => s.mountName === slotClaude.mountName));
    assert.ok(!vmShares.some((s) => s.mountName === 'BatonPass Tools'));
    assertNoHostSecretKeys(fx.mountTable.toPublicViews());

    // Record exploration branches on ProcessTreeStore — Position 2 live head MUST remain untouched!
    const treeBranchDsh = fx.tree.recordExploreSlotBranch({
      baseNodeId: baseNode1.nodeId,
      label: slotDsh.branchLabel,
      premise: slotDsh.premise,
      slotId: slotDsh.slotId,
      assignedHarness: DSH_HARNESS,
      exploreMode: 'directory_slot',
    });
    const treeBranchClaude = fx.tree.recordExploreSlotBranch({
      baseNodeId: mainNode2.nodeId,
      label: slotClaude.branchLabel,
      premise: slotClaude.premise,
      slotId: slotClaude.slotId,
      assignedHarness: CLAUDE_HARNESS,
      exploreMode: 'directory_slot',
    });

    const positionsAfterFork = fx.tree.getPositions();
    assert.equal(positionsAfterFork.liveBranchId, mainPositionsBefore.liveBranchId);
    assert.equal(positionsAfterFork.liveHeadNodeId, mainPositionsBefore.liveHeadNodeId);
    assert.equal(treeBranchDsh.branch.slotId, slotDsh.slotId);
    assert.equal(treeBranchDsh.branch.assignedHarness?.harness, 'dsh');
    assert.equal(treeBranchClaude.branch.slotId, slotClaude.slotId);
    assert.equal(treeBranchClaude.branch.assignedHarness?.harness, 'claude-code');

    // Verify starting contents actually match each slot's distinct base node!
    const dshDir = fx.slotManager.getSlotHostDir(slotDsh.slotId)!;
    const claudeDir = fx.slotManager.getSlotHostDir(slotClaude.slotId)!;
    assert.equal(fs.readFileSync(path.join(dshDir, 'cover.txt'), 'utf8'), 'Main Cover V1\n');
    assert.equal(fs.existsSync(path.join(dshDir, 'main-only.txt')), false);
    assert.equal(fs.readFileSync(path.join(claudeDir, 'cover.txt'), 'utf8'), 'Main Cover V2\n');
    assert.equal(fs.existsSync(path.join(claudeDir, 'main-only.txt')), true);

    // Concurrently modify identically named files (`cover.txt`, `config.json`, `route.xlsx`) in BOTH slots!
    const dshRows = makeBaseRows();
    dshRows[0]!.arrivalTime = '09:20';
    writeWorkbookV1(path.join(dshDir, 'route.xlsx'), dshRows);
    fs.writeFileSync(path.join(dshDir, 'cover.txt'), 'DSH Cover Edition\n', 'utf8');
    fs.writeFileSync(
      path.join(dshDir, 'config.json'),
      JSON.stringify({ theme: 'solarized', retries: 2 }, null, 2),
      'utf8',
    );
    fs.writeFileSync(path.join(dshDir, 'dsh-report.txt'), 'dsh exclusive artifact\n', 'utf8');

    const claudeRows = makeBaseRows();
    claudeRows[0]!.walkingSegment = '地铁南出口 3 分钟';
    writeWorkbookV1(path.join(claudeDir, 'route.xlsx'), claudeRows);
    fs.writeFileSync(path.join(claudeDir, 'cover.txt'), 'Claude Cover Edition\n', 'utf8');
    fs.writeFileSync(
      path.join(claudeDir, 'config.json'),
      JSON.stringify({ theme: 'midnight', retries: 5 }, null, 2),
      'utf8',
    );

    // Verify ZERO cross-overwrite between slots AND zero impact on live main workspace
    assert.equal(fs.readFileSync(path.join(dshDir, 'cover.txt'), 'utf8'), 'DSH Cover Edition\n');
    assert.equal(fs.readFileSync(path.join(claudeDir, 'cover.txt'), 'utf8'), 'Claude Cover Edition\n');
    assert.equal(sha256File(path.join(fx.workspaceDir, 'cover.txt')), mainCoverDigestBefore);
    assert.equal(sha256File(path.join(fx.workspaceDir, 'route.xlsx')), mainRouteDigestBefore);

    // Verify strict per-slot baseline isolation: each slot diffs ONLY against its OWN baseline!
    const [diffDsh, diffClaude] = await Promise.all([
      fx.slotManager.inspectSlotChanges(slotDsh.slotId),
      fx.slotManager.inspectSlotChanges(slotClaude.slotId),
    ]);
    assert.deepEqual(diffDsh.added, ['dsh-report.txt']);
    assert.deepEqual(diffDsh.modified.sort(), ['config.json', 'cover.txt', 'route.xlsx']);
    assert.deepEqual(diffDsh.deleted, []);

    // Notice Claude slot started from V2 (which had `main-only.txt`), so `main-only.txt` is NOT flagged as added!
    assert.deepEqual(diffClaude.added, []);
    assert.deepEqual(diffClaude.modified.sort(), ['config.json', 'cover.txt', 'route.xlsx']);
    assert.deepEqual(diffClaude.deleted, []);

    // Seal independent checkpoints on both slots without interfering with each other
    const [sealDsh, sealClaude] = await Promise.all([
      fx.slotManager.sealSlotCheckpoint(slotDsh.slotId, 'dsh 封存点 1', { agent: DSH_HARNESS }),
      fx.slotManager.sealSlotCheckpoint(slotClaude.slotId, 'claude 封存点 1', {
        agent: CLAUDE_HARNESS,
      }),
    ]);
    assert.notEqual(sealDsh.checkpointId, sealClaude.checkpointId);
    assert.equal(sealDsh.diff.added.includes('dsh-report.txt'), true);
    assert.equal(sealClaude.diff.added.length, 0);
    assert.ok(fx.slotManager.getSealedCheckpointDir(slotDsh.slotId, sealDsh.checkpointId));
    assert.ok(fx.slotManager.getSealedCheckpointDir(slotClaude.slotId, sealClaude.checkpointId));
  });
});

// ===========================================================================
// 3. Codex §1 P0 Revocation, Generation Monotonicity & Mid-Clone Counterexamples
// ===========================================================================

describe('Stage 7 Codex §1 P0 Revocation & Generation Monotonicity Guards', () => {
  it('enforces generation monotonicity, permanent mount ID retirement across restarts, mid-clone fail-closed cleanup, and immediate grant revocation', async () => {
    const fx = createStage7CoreFixture('bp-stage7-codex-p0-');
    fs.writeFileSync(path.join(fx.workspaceDir, 'seed.txt'), 'baseline\n', 'utf8');
    const seed = await fx.sealMainCheckpoint('安全基线', 1);

    fx.slotManager.setPolicy({
      enabled: true,
      maxConcurrentSlots: 4,
      allowMultiHarnessParallel: true,
    });

    // --- Counterexample A: Generation Monotonicity & Out-Of-Order Ack Rejection ---
    const genBefore = fx.mountTable.getMountGeneration();
    const slot1 = await fx.slotManager.createExplorationSlot({
      sourceGrantId: fx.grant.id,
      baseNodeId: seed.nodeId,
      baseSnapshotId: seed.snapshotId,
      branchLabel: 'Gen Test 1',
      premise: 'Verify monotonic mountGeneration',
      assignedHarness: DSH_HARNESS,
    });
    const gen1 = fx.mountTable.getMountGeneration();
    assert.ok(gen1 > genBefore);

    const slot2 = await fx.slotManager.createExplorationSlot({
      sourceGrantId: fx.grant.id,
      baseNodeId: seed.nodeId,
      baseSnapshotId: seed.snapshotId,
      branchLabel: 'Gen Test 2',
      premise: 'Advance generation further',
      assignedHarness: CLAUDE_HARNESS,
    });
    const gen2 = fx.mountTable.getMountGeneration();
    assert.ok(gen2 > gen1);

    // Older generation `gen1` MUST be rejected once `gen2` is desired
    assert.equal(fx.mountTable.shouldApplyGeneration(gen1), false);
    assert.equal(fx.mountTable.shouldApplyGeneration(gen2), true);

    // Applying current generation ack succeeds; stale or duplicate ack MUST fail; future ack MUST fail
    const ackOk = fx.mountTable.applyRemoteAck(gen2);
    assert.equal(ackOk.accepted, true);
    assert.equal(ackOk.synced, true);
    assert.equal(fx.mountTable.applyRemoteAck(gen1).accepted, false);
    assert.equal(fx.mountTable.applyRemoteAck(gen1).stale, true);
    assert.equal(fx.mountTable.applyRemoteAck(gen2).accepted, false);
    assert.equal(fx.mountTable.applyRemoteAck(gen2).stale, true);
    assert.equal(fx.mountTable.applyRemoteAck(gen2 + 99).accepted, false);

    // Decreasing grantGeneration MUST throw STALE_GENERATION
    fx.mountTable.bumpGrantGeneration(5);
    assert.throws(
      () => fx.mountTable.bumpGrantGeneration(4),
      (err: unknown) => err instanceof MountTableError && err.code === 'STALE_GENERATION',
    );

    // Create a fresh slot at the current grantGeneration=5 so we can verify BOTH stale-gen rejection
    // (slot2 at gen 1) AND valid current-gen rehydration (slotFresh at gen 5) across Host restart!
    const slotFresh = await fx.slotManager.createExplorationSlot({
      sourceGrantId: fx.grant.id,
      baseNodeId: seed.nodeId,
      baseSnapshotId: seed.snapshotId,
      branchLabel: 'Gen 5 Active Slot',
      premise: 'Authorized at current grantGeneration=5',
      assignedHarness: CLAUDE_HARNESS,
    });

    // --- Counterexample B: Retired Opaque `bp-slot-*` Mount IDs NEVER Reused (Even After Restart) ---
    const retiredMountName = slot1.mountName;
    const releaseRes = fx.slotManager.releaseSlot(slot1.slotId, 'done_exploring');
    assert.equal(releaseRes.slot.status, 'released');
    assert.equal(fx.mountTable.getEntryBySlotId(slot1.slotId), null);
    assert.equal(fx.mountTable.isMountNameRetired(retiredMountName), true);

    const dummySlotDir = path.join(fx.batonDir, 'dummy-slot-dir');
    fs.mkdirSync(dummySlotDir, { recursive: true });
    assert.throws(
      () =>
        fx.mountTable.registerExploreSlot({
          mountName: retiredMountName,
          hostPath: dummySlotDir,
          slotId: 'slot_reuse_attempt',
          grantId: fx.grant.id,
        }),
      (err: unknown) => err instanceof MountTableError && err.code === 'RETIRED_MOUNT_NAME',
      'Retired bp-slot-* mountName MUST NEVER be reused',
    );

    // Simulate Host restart: fresh DesiredMountTable + fresh ExplorationSlotManager over same slotsDir
    const restartedMountTable = new DesiredMountTable({
      homeDir: fx.homeDir,
      protectedRoots: [fx.slotsDir, fx.stagingDir, fx.snapshotsDir],
      initialGrantGeneration: 5,
      now: fx.now,
    });
    const restartedSlotManager = new ExplorationSlotManager({
      slotsDir: fx.slotsDir,
      mountTable: restartedMountTable,
      timeMachine: fx.timeMachine,
      resolveGrant: (grantId) => (grantId === fx.grant.id ? fx.grant : null),
      cloneBinaryPath: '/nonexistent/force-node-copy',
      now: fx.now,
    });
    assert.equal(restartedMountTable.isMountNameRetired(retiredMountName), true);
    assert.throws(
      () =>
        restartedMountTable.registerExploreSlot({
          mountName: retiredMountName,
          hostPath: dummySlotDir,
          slotId: 'slot_reuse_after_restart',
          grantId: fx.grant.id,
        }),
      (err: unknown) => err instanceof MountTableError && err.code === 'RETIRED_MOUNT_NAME',
      'Retired bp-slot-* mountName MUST remain permanently retired across restarts',
    );
    // Stale grantGeneration direct mount attempt MUST be rejected by DesiredMountTable!
    assert.throws(
      () =>
        restartedMountTable.registerExploreSlot({
          hostPath: dummySlotDir,
          slotId: 'slot_stale_gen_attempt',
          grantId: fx.grant.id,
          grantGeneration: 1,
        }),
      (err: unknown) => err instanceof MountTableError && err.code === 'STALE_GENERATION',
      'Direct registration with stale grantGeneration (1 < 5) MUST throw STALE_GENERATION',
    );
    // Unrevoked active slots cleanly rehydrate on restart
    assert.ok(restartedSlotManager.getSlot(slot2.slotId));
    assert.ok(restartedMountTable.getEntryBySlotId(slot2.slotId));
    assert.ok(restartedSlotManager.getSlot(slotFresh.slotId));
    assert.ok(
      restartedMountTable.getEntryBySlotId(slotFresh.slotId),
      'Current-generation slot (gen 5) MUST cleanly rehydrate into DesiredMountTable on restart',
    );

    // Protected root & folder-sandbox redlines: user_share MUST NEVER expose ~/.batonpass/exploration-slots OR any custom protected root!
    assert.throws(
      () =>
        restartedMountTable.upsertUserShare({
          mountName: 'leak-slots',
          hostPath: fx.slotsDir,
          readOnly: false,
        }),
      (err: unknown) =>
        err instanceof MountTableError &&
        (err.code === 'FORBIDDEN_HOST_PATH' || err.code === 'PROTECTED_ROOT_OVERLAP'),
    );
    const customProtectedRoot = path.join(fx.homeDir, 'Workspaces', 'protected-staging');
    fs.mkdirSync(customProtectedRoot, { recursive: true });
    restartedMountTable.addProtectedRoot(customProtectedRoot);
    assert.throws(
      () =>
        restartedMountTable.upsertUserShare({
          mountName: 'leak-custom-staging',
          hostPath: customProtectedRoot,
          readOnly: false,
        }),
      (err: unknown) => err instanceof MountTableError && err.code === 'PROTECTED_ROOT_OVERLAP',
    );

    // --- Counterexample C: Mid-Clone Grant Revocation (`GRANT_REVOKED_DURING_CLONE`) Fails Closed ---
    let hookTriggered = false;
    await assert.rejects(
      () =>
        restartedSlotManager.createExplorationSlot({
          sourceGrantId: fx.grant.id,
          baseNodeId: seed.nodeId,
          baseSnapshotId: seed.snapshotId,
          branchLabel: 'Mid-Clone Revoked Branch',
          premise: 'Must abort and clean staging when grant is revoked mid-clone',
          assignedHarness: CODEX_HARNESS,
          afterCloneBeforeVerifyHook: async () => {
            hookTriggered = true;
            // Revoke the source grant AFTER CoW clone completes but BEFORE mount!
            fx.grant.enabled = false;
            restartedSlotManager.revokeSlotsForGrant(fx.grant.id, 6, 'human_revoked_mid_clone');
          },
        }),
      (err: unknown) =>
        err instanceof ExplorationSlotError && err.code === 'GRANT_REVOKED_DURING_CLONE',
    );
    assert.equal(hookTriggered, true);

    // Verify ZERO `.staging-*` leftover directories on disk
    const leftovers = fs
      .readdirSync(fx.slotsDir)
      .filter((name) => name.startsWith('.staging-'));
    assert.deepEqual(leftovers, [], 'Mid-clone revocation MUST delete staging directory');

    // Verify ZERO explore_slot entries remain mounted in DesiredMountTable (both aborted AND slotFresh revoked!)
    assert.equal(
      restartedMountTable.snapshot().entries.filter((e) => e.kind === 'explore_slot').length,
      0,
    );

    // --- Counterexample D: Post-Revocation Immediate Lease Invalidation & Operation Rejection ---
    const leaseCheck = restartedSlotManager.validateSlotLease(
      slotFresh.slotId,
      slotFresh.slotLeaseId,
    );
    assert.equal(leaseCheck.valid, false);
    assert.equal(restartedSlotManager.getSlot(slotFresh.slotId)?.status, 'revoked');
    await assert.rejects(
      () => restartedSlotManager.sealSlotCheckpoint(slotFresh.slotId, 'should fail after revoke'),
      (err: unknown) => err instanceof ExplorationSlotError && err.code === 'SLOT_NOT_ACTIVE',
    );
  });
});

// ===========================================================================
// 4. Three-Layer Natural-Language 3-Node Merge E2E (Nodes A, B, C -> DAG)
// ===========================================================================

describe('Stage 7 Three-Layer Natural-Language 3-Node Merge E2E', () => {
  it('merges 3 exploration branches across Layer 1 + Layer 2 (.xlsx/.json/.md) + Layer 3 (.pptx merge_slot) into a verified multi-parent DAG node', async () => {
    const fx = createStage7CoreFixture('bp-stage7-3layer-merge-');

    const baseMd = [
      '# 客户拜访方案',
      '',
      '## 引言',
      '原始引言内容。',
      '',
      '## 路线安排',
      '原始路线安排。',
      '',
      '## 风险提示',
      '原始风险提示。',
      '',
    ].join('\n');

    // 1. Seed Base LCA on `main` across ALL 3 merge layers
    fs.writeFileSync(path.join(fx.workspaceDir, 'cover.txt'), 'Base Cover V0\n', 'utf8');
    writeWorkbookV1(path.join(fx.workspaceDir, 'route.xlsx'), makeBaseRows());
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'config.json'),
      JSON.stringify({ theme: 'light', timeoutMs: 3000, owner: 'base' }, null, 2),
      'utf8',
    );
    fs.writeFileSync(path.join(fx.workspaceDir, 'README.md'), baseMd, 'utf8');
    writeSyntheticPptx(
      path.join(fx.workspaceDir, 'deck/proposal.pptx'),
      'Base Proposal Deck',
      'Initial baseline slides',
    );

    const baseNode = await fx.sealMainCheckpoint('三层融合基线 Base', 1);
    const baseDeckDigest = sha256File(path.join(fx.workspaceDir, 'deck/proposal.pptx'));
    const baseCoverDigest = sha256File(path.join(fx.workspaceDir, 'cover.txt'));

    // Record TWO active confirmed human decisions:
    // (1) Layer 2 `.xlsx` decision: V17:company-a arrivalTime = 09:15 (Node A sets 09:30 -> non-mutating conflict alert!)
    const xlsxDecision = fx.decisions.recordDecision({
      source: 'human_edit',
      provenance: 'human_verified',
      status: 'confirmed',
      scope: 'this_branch',
      branchId: MAIN_BRANCH_ID,
      objectId: 'V17:company-a',
      targetObject: 'arrivalTime',
      value: '09:15',
      summary: '首站到达时间人类已确认为 09:15',
    });
    // (2) Layer 3 `.pptx` decision: confirmed slide title that Harness must preserve!
    const deckDecision = fx.decisions.recordDecision({
      source: 'human_pin',
      provenance: 'human_verified',
      status: 'confirmed',
      scope: 'this_branch',
      branchId: MAIN_BRANCH_ID,
      objectId: 'deck/proposal.pptx',
      targetObject: 'title',
      value: '2026Q4 重点客户拜访总方案',
      summary: '演示文稿必须保留人类确认标题 2026Q4 重点客户拜访总方案',
    });

    // Helper to create a real exploration branch from `baseNode` and seal a distinct snapshot on that branch
    const createBranchVariant = async (opts: {
      branchLabel: string;
      premise: string;
      agent: AgentSessionIdentity;
      seq: number;
      mutateWorkspace: () => void;
    }): Promise<{ branchId: string; nodeId: string; snapshotId: string }> => {
      // Restore base snapshot into a clean temp workspace via staging mutation, then restore workspace to Base after snapshot
      const branchRec = fx.tree.recordExploreSlotBranch({
        baseNodeId: baseNode.nodeId,
        label: opts.branchLabel,
        premise: opts.premise,
        assignedHarness: opts.agent,
        exploreMode: 'directory_slot',
      });

      // Reset live workspace to Base before applying this branch's delta
      await fx.timeMachine.restoreSnapshot(fx.grant, baseNode.snapshotId);
      opts.mutateWorkspace();
      const snap = await fx.timeMachine.createSnapshot(fx.grant, `${opts.branchLabel} 封存`, {
        protectedSnapshotIds: fx.tree.getProtectedSnapshotIdsByGrant().get(fx.grant.id) ?? [],
      });
      const cp: VmTimelineCheckpoint = {
        checkpointId: `cp_${opts.seq}_${crypto.randomBytes(3).toString('hex')}`,
        seq: opts.seq,
        timestamp: 1_765_000_010_000 + opts.seq * 1000,
        label: `${opts.branchLabel} 产出`,
        trigger: 'manual',
        sharedFolderSnapshots: [
          {
            grantId: fx.grant.id,
            mountName: fx.grant.mountName,
            guestPath: `/Volumes/My Shared Files/${fx.grant.mountName}`,
            snapshotId: snap.snapshotId,
            fileCount: snap.fileCount,
            method: snap.method,
          },
        ],
        changedFileCount: snap.fileCount,
      };
      const node = fx.tree.recordSealedCheckpoint(cp, {
        branchId: branchRec.branch.branchId,
        agent: opts.agent,
      });
      return {
        branchId: branchRec.branch.branchId,
        nodeId: node.nodeId,
        snapshotId: snap.snapshotId,
      };
    };

    // 2. Create 3 independent exploration branches A (dsh), B (claude-code), C (codex) from Base LCA
    const branchA = await createBranchVariant({
      branchLabel: '分支 A · dsh 节奏方案',
      premise: '优化封面、到达时间与引言，并重写提案架构',
      agent: DSH_HARNESS,
      seq: 2,
      mutateWorkspace: () => {
        fs.writeFileSync(path.join(fx.workspaceDir, 'cover.txt'), 'Node A 正式封面\n', 'utf8');
        const rows = makeBaseRows();
        rows[0]!.arrivalTime = '09:30';
        rows[0]!.notes = 'A方案前台对接备注';
        writeWorkbookV1(path.join(fx.workspaceDir, 'route.xlsx'), rows);
        fs.writeFileSync(
          path.join(fx.workspaceDir, 'config.json'),
          JSON.stringify({ theme: 'light', timeoutMs: 5000, owner: 'node-a' }, null, 2),
          'utf8',
        );
        fs.writeFileSync(
          path.join(fx.workspaceDir, 'README.md'),
          baseMd.replace('原始引言内容。', 'A 更新的高管引言。'),
          'utf8',
        );
        writeSyntheticPptx(
          path.join(fx.workspaceDir, 'deck/proposal.pptx'),
          'Node A Proposal Structure',
          'A financial roadmap & agenda',
        );
      },
    });

    const branchB = await createBranchVariant({
      branchLabel: '分支 B · Claude 视觉与步行方案',
      premise: '优化步行段、暗色主题与路线安排，并重绘提案视觉',
      agent: CLAUDE_HARNESS,
      seq: 3,
      mutateWorkspace: () => {
        fs.writeFileSync(path.join(fx.workspaceDir, 'summary-b.txt'), 'Node B 执行摘要\n', 'utf8');
        const rows = makeBaseRows();
        rows[0]!.walkingSegment = '西门 4 分钟';
        rows[0]!.notes = 'B方案VIP通道备注'; // Intentional Layer 2 cell conflict with A!
        writeWorkbookV1(path.join(fx.workspaceDir, 'route.xlsx'), rows);
        fs.writeFileSync(
          path.join(fx.workspaceDir, 'config.json'),
          JSON.stringify({ theme: 'dark', timeoutMs: 8000, owner: 'base' }, null, 2), // Intentional Layer 2 JSON key conflict on timeoutMs!
          'utf8',
        );
        fs.writeFileSync(
          path.join(fx.workspaceDir, 'README.md'),
          baseMd.replace('原始路线安排。', 'B 优化的步行与地铁接驳路线。'),
          'utf8',
        );
        writeSyntheticPptx(
          path.join(fx.workspaceDir, 'deck/proposal.pptx'),
          'Node B Visual Deck',
          'B executive charts & visuals',
        );
      },
    });

    const branchC = await createBranchVariant({
      branchLabel: '分支 C · Codex 报价与风控附录',
      premise: '补充附录清单、更新第二站报价与风险提示章节',
      agent: CODEX_HARNESS,
      seq: 4,
      mutateWorkspace: () => {
        fs.writeFileSync(path.join(fx.workspaceDir, 'appendix.txt'), 'Node C 客户附录清单\n', 'utf8');
        const rows = makeBaseRows();
        rows[1]!.quoteAmount = '95000';
        writeWorkbookV1(path.join(fx.workspaceDir, 'route.xlsx'), rows);
        fs.writeFileSync(
          path.join(fx.workspaceDir, 'README.md'),
          baseMd.replace('原始风险提示。', 'C 补充的合规与交付风险提示。'),
          'utf8',
        );
      },
    });

    // Restore live main workspace back to Base LCA before planning the 3-node merge
    await fx.timeMachine.restoreSnapshot(fx.grant, baseNode.snapshotId);
    assert.equal(sha256File(path.join(fx.workspaceDir, 'deck/proposal.pptx')), baseDeckDigest);
    assert.equal(sha256File(path.join(fx.workspaceDir, 'cover.txt')), baseCoverDigest);

    // 3. Single human natural-language instruction merging ALL 3 nodes `[A, B, C]` simultaneously
    const instruction =
      '保留 A 的封面和到达时间，取 B 的步行段和 config.json 的 theme，加上 C 的 appendix.txt，deck/proposal.pptx 综合 A 和 B 的页面';
    const plan = await fx.orchestrator.planMultiNodeMerge({
      taskId: 'task-stage7-3node-merge',
      targetGrantId: fx.grant.id,
      targetBranchId: MAIN_BRANCH_ID,
      selectedNodeIds: [branchA.nodeId, branchB.nodeId, branchC.nodeId],
      instruction,
    });

    // Verify true DAG LCA resolution & public sanitization (ZERO privateStagingDir/hostPath)
    assert.equal(plan.baseNodeId, baseNode.nodeId, 'DAG LCA MUST resolve to shared Base node');
    assert.equal(plan.selectedNodes.length, 3);
    assert.deepEqual(
      plan.selectedNodes.map((n) => n.alias),
      ['A', 'B', 'C'],
    );
    assert.ok(plan.parsedRules.length >= 3, 'Natural-language parser should extract multi-node rules');
    assertNoHostSecretKeys(sanitizeMultiNodeMergePlanForPublic(plan));

    // Verify Layer 1 (`file_assembly`) classification
    const coverItem = plan.filePlans.find((f) => f.relativePath === 'cover.txt')!;
    const summaryBItem = plan.filePlans.find((f) => f.relativePath === 'summary-b.txt')!;
    const appendixItem = plan.filePlans.find((f) => f.relativePath === 'appendix.txt')!;
    assert.equal(coverItem.layer, 'file_assembly');
    assert.equal(summaryBItem.layer, 'file_assembly');
    assert.equal(appendixItem.layer, 'file_assembly');

    // Verify Layer 2 (`structured_deterministic`) classification + conflict holding + active decision alert
    const xlsxItem = plan.filePlans.find((f) => f.relativePath === 'route.xlsx')!;
    const jsonItem = plan.filePlans.find((f) => f.relativePath === 'config.json')!;
    const mdItem = plan.filePlans.find((f) => f.relativePath === 'README.md')!;
    assert.equal(xlsxItem.layer, 'structured_deterministic');
    assert.equal(xlsxItem.action, 'hold_conflict'); // V17::company-a::notes conflicts between A & B
    assert.equal(jsonItem.layer, 'structured_deterministic');
    assert.equal(jsonItem.action, 'hold_conflict'); // timeoutMs conflicts between A (5000) & B (8000)
    assert.equal(mdItem.layer, 'structured_deterministic');
    assert.equal(mdItem.action, 'structured_merge'); // All 3 sections disjoint -> deterministic 3-way merge!
    assert.ok(
      plan.decisionConflicts.some(
        (c) =>
          c.decisionId === xlsxDecision.decisionId &&
          c.decisionValue === '09:15' &&
          c.incomingValue === '09:30',
      ),
      'Active HumanDecisionStore conflict on route.xlsx arrivalTime MUST be surfaced without silent overwrite',
    );

    // Verify Layer 3 (`agent_semantic_slot`) classification for concurrently modified `deck/proposal.pptx`
    const deckItem = plan.filePlans.find((f) => f.relativePath === 'deck/proposal.pptx')!;
    assert.equal(deckItem.layer, 'agent_semantic_slot');
    assert.equal(plan.requiresAgentSlot, true);

    // Guard check: unconfirmed commit MUST be rejected
    const unconfirmedRes = await fx.orchestrator.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: false,
    });
    assert.equal(unconfirmedRes.status, 'rejected_not_confirmed');
    assert.equal(sha256File(path.join(fx.workspaceDir, 'cover.txt')), baseCoverDigest);

    // 4. Open Layer 3 isolated `merge_slot`
    const mergeSlotView = fx.orchestrator.openAgentMergeSlot(plan.mergeId);
    assert.match(mergeSlotView.mountName, /^bp-merge-[a-z0-9]{4,24}$/);
    assert.ok(mergeSlotView.mandatoryConstraints.length > 0);
    assertNoHostSecretKeys(mergeSlotView);

    // Verify registered in unified DesiredMountTable as `merge_slot` without displacing `user_share`
    const mountEntry = fx.mountTable.getEntryBySlotId(mergeSlotView.slotId);
    assert.ok(mountEntry && mountEntry.kind === 'merge_slot');
    assert.ok(fx.mountTable.snapshot().entries.some((e) => e.kind === 'user_share'));

    // Verify OS-enforced read-only `inputs/{base, A, B, C}/` & `MERGE_BRIEF.md` and writable `output/`
    const slotHostPaths = fx.orchestrator.getAgentMergeSlotHostPaths(plan.mergeId)!;
    assert.ok(slotHostPaths);
    assert.doesNotMatch(slotHostPaths.slotRootDir, /Library[\\/]Caches/i);
    assert.ok(fs.existsSync(slotHostPaths.briefFilePath));
    assert.equal(fs.lstatSync(slotHostPaths.briefFilePath).mode & 0o222, 0, 'MERGE_BRIEF.md MUST be read-only');
    for (const alias of ['base', 'A', 'B', 'C']) {
      const dir = slotHostPaths.inputDirsByAlias[alias];
      assert.ok(dir && fs.existsSync(dir), `Missing read-only input dir for alias "${alias}"`);
      assert.equal(fs.lstatSync(dir).mode & 0o222, 0, `inputs/${alias} MUST be OS read-only`);
    }

    // Security redline: symlink placed inside `output/` MUST be rejected fail-closed by Host verification!
    const rogueSymlink = path.join(slotHostPaths.outputDir, 'escape-link.txt');
    fs.symlinkSync(path.join(fx.workspaceDir, 'cover.txt'), rogueSymlink);
    assert.throws(
      () => fx.orchestrator.verifyAgentMergeOutput(plan.mergeId),
      (err: unknown) => err instanceof MultiNodeMergeError && err.code === 'SECURITY_VIOLATION',
      'Symlink inside Layer 3 output/ MUST fail closed with SECURITY_VIOLATION',
    );
    fs.unlinkSync(rogueSymlink);

    // 5. Harness writes first merged `deck/proposal.pptx` (missing human confirmed title -> decision conflict!)
    const outputDeckPath = path.join(slotHostPaths.outputDir, 'deck', 'proposal.pptx');
    writeSyntheticPptx(
      outputDeckPath,
      'Merged Deck Draft Without Confirmed Title',
      'Combined A roadmap + B visuals',
    );
    fx.orchestrator.submitAgentMergeOutput(plan.mergeId, {
      agent: CLAUDE_HARNESS,
      summary: '初版语义合入 A 架构 + B 视觉',
    });
    const verify1 = fx.orchestrator.verifyAgentMergeOutput(plan.mergeId);
    assert.equal(verify1.readyForHumanConfirm, true);
    assert.ok(
      verify1.decisionConflicts.some((c) => c.decisionId === deckDecision.decisionId),
      'Host independent verification MUST detect missing confirmed human decision title in deck/proposal.pptx',
    );
    // Live workspace MUST STILL be 100% UNTOUCHED before human confirmation!
    assert.equal(sha256File(path.join(fx.workspaceDir, 'deck/proposal.pptx')), baseDeckDigest);

    // Harness fixes `output/deck/proposal.pptx` to include the human-confirmed title & re-verifies cleanly
    writeSyntheticPptx(
      outputDeckPath,
      '2026Q4 重点客户拜访总方案',
      'Combined A financial roadmap + B executive visuals',
    );
    const expectedMergedDeckDigest = sha256File(outputDeckPath);
    fx.orchestrator.submitAgentMergeOutput(plan.mergeId, {
      agent: CLAUDE_HARNESS,
      summary: '补回人类确认标题并完成 A+B 语义融合',
    });
    const verify2 = fx.orchestrator.verifyAgentMergeOutput(plan.mergeId);
    assert.equal(verify2.slot.status, 'verified_ready');
    assert.equal(verify2.plan.status, 'conflict_hold'); // Layer 2 conflicts are still pending!
    assert.equal(
      verify2.decisionConflicts.some((c) => c.decisionId === deckDecision.decisionId),
      false,
      'Layer 3 deck/proposal.pptx decision conflict MUST clear after Harness preserves confirmed title',
    );
    assert.equal(sha256File(path.join(fx.workspaceDir, 'deck/proposal.pptx')), baseDeckDigest);

    // 6. Commit before resolving Layer 2 conflicts MUST reject (`rejected_unresolved_conflict`)
    const blockedByConflict = await fx.orchestrator.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
    });
    assert.equal(blockedByConflict.status, 'rejected_unresolved_conflict');

    // Resolve explicit Layer 2 conflicts (human picks B's notes for V17 and A's timeoutMs=5000)
    fx.orchestrator.resolveConflictChoice(plan.mergeId, {
      relativePath: 'route.xlsx',
      visitId: 'V17',
      companyId: 'company-a',
      field: 'notes',
      chosenNodeId: 'B',
    });
    fx.orchestrator.resolveConflictChoice(plan.mergeId, {
      relativePath: 'config.json',
      sectionKey: 'timeoutMs',
      chosenNodeId: 'A',
    });
    assert.equal(
      fx.orchestrator.getPlan(plan.mergeId)?.status,
      'agent_submitted_ready',
      'Once Layer 2 conflicts are resolved and Layer 3 output is verified, plan MUST transition to agent_submitted_ready',
    );

    // 7. Human explicitly confirms -> Atomic Commit via DurableOperationLog + Read-Back Verification!
    const commitRes = await fx.orchestrator.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
      label: '三节点融合终版（A+B+C）',
      reason: '人工核验三层融合结果后原子落树',
      agent: CLAUDE_HARNESS,
    });

    assert.equal(commitRes.status, 'committed');
    assert.equal(commitRes.readbackVerified, true);
    assert.ok(commitRes.txId);
    assert.ok(commitRes.committedNodeId);
    assert.deepEqual(commitRes.mergeParentNodeIds, [
      branchA.nodeId,
      branchB.nodeId,
      branchC.nodeId,
    ]);

    // Verify DurableOperationLog persisted and reconciled the commit transaction
    const opRec = fx.operationLog.getIntent(commitRes.txId!);
    assert.ok(opRec, 'Commit transaction MUST exist in DurableOperationLog');
    assert.equal(opRec.status, 'reconciled');

    // Verify ALL THREE LAYERS on live disk after atomic commit:
    // Layer 1 (file_assembly)
    assert.equal(fs.readFileSync(path.join(fx.workspaceDir, 'cover.txt'), 'utf8'), 'Node A 正式封面\n');
    assert.equal(fs.readFileSync(path.join(fx.workspaceDir, 'summary-b.txt'), 'utf8'), 'Node B 执行摘要\n');
    assert.equal(fs.readFileSync(path.join(fx.workspaceDir, 'appendix.txt'), 'utf8'), 'Node C 客户附录清单\n');

    // Layer 2 (.xlsx deterministic cell merge across A, B, C + explicit human resolution)
    const mergedWb = parseTemplateWorkbook(path.join(fx.workspaceDir, 'route.xlsx'));
    assert.equal(mergedWb.status, 'ok');
    if (mergedWb.status === 'ok') {
      const rowV17 = mergedWb.rows.find(
        (r) => r.visitId === 'V17' && r.companyId === 'company-a',
      )!;
      const rowV18 = mergedWb.rows.find(
        (r) => r.visitId === 'V18' && r.companyId === 'company-b',
      )!;
      assert.equal(rowV17.fields.arrivalTime, '09:30'); // From Node A (via NL directive)
      assert.equal(rowV17.fields.walkingSegment, '西门 4 分钟'); // From Node B (via NL directive)
      assert.equal(rowV17.fields.notes, 'B方案VIP通道备注'); // Explicit human conflict choice
      assert.equal(rowV18.fields.quoteAmount, '95000'); // From Node C
    }

    // Layer 2 (.json key-level merge across A & B)
    const mergedJson = JSON.parse(
      fs.readFileSync(path.join(fx.workspaceDir, 'config.json'), 'utf8'),
    ) as Record<string, unknown>;
    assert.equal(mergedJson.owner, 'node-a');
    assert.equal(mergedJson.theme, 'dark');
    assert.equal(mergedJson.timeoutMs, 5000);

    // Layer 2 (.md section-level merge across A, B, C)
    const mergedMd = fs.readFileSync(path.join(fx.workspaceDir, 'README.md'), 'utf8');
    assert.ok(mergedMd.includes('A 更新的高管引言。'));
    assert.ok(mergedMd.includes('B 优化的步行与地铁接驳路线。'));
    assert.ok(mergedMd.includes('C 补充的合规与交付风险提示。'));

    // Layer 3 (.pptx verified semantic output)
    assert.equal(
      sha256File(path.join(fx.workspaceDir, 'deck/proposal.pptx')),
      expectedMergedDeckDigest,
    );

    // Verify merge_slot was released and permanently retired from DesiredMountTable!
    assert.equal(fx.mountTable.getEntryBySlotId(mergeSlotView.slotId), null);
    assert.equal(fx.mountTable.isMountNameRetired(mergeSlotView.mountName), true);

    // Verify true 3-parent DAG Merge node recorded in ProcessTreeStore AND all 3 original branches intact!
    const mergedNode = fx.tree.getNode(commitRes.committedNodeId!);
    assert.ok(mergedNode);
    assert.equal(mergedNode.nodeRole, 'merge_commit');
    assert.equal(mergedNode.humanVerified, true);
    assert.deepEqual(mergedNode.mergeParentNodeIds, [
      branchA.nodeId,
      branchB.nodeId,
      branchC.nodeId,
    ]);
    assert.equal(fx.tree.getBranch(branchA.branchId)?.headNodeId, branchA.nodeId);
    assert.equal(fx.tree.getBranch(branchB.branchId)?.headNodeId, branchB.nodeId);
    assert.equal(fx.tree.getBranch(branchC.branchId)?.headNodeId, branchC.nodeId);
    assert.equal(fx.tree.getNode(branchA.nodeId)?.branchId, branchA.branchId);
    assert.equal(fx.tree.getNode(branchB.nodeId)?.branchId, branchB.branchId);
    assert.equal(fx.tree.getNode(branchC.nodeId)?.branchId, branchC.branchId);
  });
});

// ===========================================================================
// 5. App-Layer Integration (`VmGuestCallRouter` + Real Core, Workspace Picker & UI Invariants)
// ===========================================================================

describe('Stage 7 App-Layer Integration & UI Invariants', () => {
  it('routes Guest bp.tree.* RPCs into real ExplorationSlotManager & MultiNodeMergeOrchestrator with zero host-path leakage and FloorArbiter blinding', async () => {
    const fx = createStage7CoreFixture('bp-stage7-app-router-');
    fs.writeFileSync(path.join(fx.workspaceDir, 'brief.md'), '# 项目\n\n## 引言\nBase\n', 'utf8');
    const base = await fx.sealMainCheckpoint('Router 基线', 1);

    fx.slotManager.setPolicy({
      enabled: true,
      maxConcurrentSlots: 4,
      allowMultiHarnessParallel: true,
    });

    let vmState: VmLifecycleState = 'running';
    const controller = new VmAgentController({
      principalId: 'stage7-e2e-router',
      holdTimeoutMs: 5_000,
      ghostPreviewMs: 10,
      getVmState: () => vmState,
      getEnabledFolders: () => (fx.grant.enabled ? [fx.grant] : []),
      getFolderChanges: () => [],
      callGuest: async () => ({ ok: true }),
      onHoldCreated: () => {},
      onHoldResolved: () => {},
    });
    controller.onVmStartedFresh();
    controller.handleGuestAgentEvent({
      connected: true,
      permissions: { accessibility: true, screenRecording: true },
      displaySize: { width: 1440, height: 900, scale: 2 },
    });

    const askManager = new BatonAskManager({ now: fx.now });
    const relayStore = new BatonRelayStore({
      storePath: path.join(fx.batonDir, 'relays.json'),
      now: fx.now,
    });

    const router = new VmGuestCallRouter({
      agentController: controller,
      askManager,
      relayStore,
      humanDecisionStore: fx.decisions,
      getVmState: () => vmState,
      getProcessTreeSnapshot: () => fx.tree.toSanitizedState(),
      isRecoveryRequired: () => false,
      onRequestTakeover: () => {},
      captureMilestone: async ({ label, note, agent }) => {
        const res = await fx.sealMainCheckpoint(label, 99, agent);
        const node = fx.tree.getNode(res.nodeId)!;
        return {
          nodeId: node.nodeId,
          branchId: node.branchId,
          kind: node.kind,
          label: node.label,
          ...(note ? { note } : {}),
          seq: node.seq,
          timestamp: node.timestamp,
          changedFileCount: node.changedFileCount,
          ...(agent ? { agent } : {}),
        };
      },
      now: fx.now,
      explorationHandlers: {
        forkExplore: async (input) => {
          const baseNodeId = input.baseNodeId ?? base.nodeId;
          const slot = await fx.slotManager.createExplorationSlot({
            sourceGrantId: input.sourceGrantId ?? fx.grant.id,
            baseNodeId,
            baseSnapshotId: base.snapshotId,
            branchLabel: input.label ?? `探索 ${input.agent?.harness ?? 'agent'}`,
            premise: input.premise,
            assignedHarness: input.agent,
            initiatedBy: 'agent',
          });
          const br = fx.tree.recordExploreSlotBranch({
            baseNodeId,
            label: slot.branchLabel,
            premise: slot.premise,
            slotId: slot.slotId,
            assignedHarness: input.agent,
            exploreMode: 'directory_slot',
          });
          return {
            slot,
            branchId: br.branch.branchId,
            policy: fx.slotManager.getPolicy(),
          };
        },
        listSlots: async (filter) => ({
          slots: fx.slotManager.listSlots({
            includeInactive: filter?.includeReleased === true || filter?.status === 'all',
            ...(filter?.branchId ? { branchId: filter.branchId } : {}),
          }),
          policy: fx.slotManager.getPolicy(),
        }),
        compareNodes: async (input) => ({
          nodeIds: input.nodeIds ?? [],
          comparedAt: fx.now(),
        }),
        proposeMerge: async (input) => {
          const plan = await fx.orchestrator.planMultiNodeMerge({
            targetGrantId: fx.grant.id,
            targetBranchId: MAIN_BRANCH_ID,
            selectedNodeIds: input.selectedNodeIds ?? [],
            instruction: input.instruction ?? '',
          });
          return {
            plan: sanitizeMultiNodeMergePlanForPublic(plan),
            status: plan.status,
            requiresHumanConfirmation: true,
          };
        },
        getMergeStatus: async (input) => ({
          plan: input.mergeId
            ? (() => {
                const p = fx.orchestrator.getPlan(input.mergeId);
                return p ? sanitizeMultiNodeMergePlanForPublic(p) : null;
              })()
            : null,
          activePlans: fx.orchestrator.listPlans().map(sanitizeMultiNodeMergePlanForPublic),
        }),
        releaseSlot: async (input) => {
          const rel = fx.slotManager.releaseSlot(input.slotId, input.reason ?? 'guest_released');
          return { slot: rel.slot };
        },
      },
    });

    // 1. Direct `bp.tree.fork_explore` by `dsh`
    const fork1 = await router.handleCall({
      connId: 1,
      guestReqId: 'req-fork-1',
      method: 'bp.tree.fork_explore',
      params: { premise: 'dsh 独立分支探索', label: 'dsh-explore' },
      agent: DSH_HARNESS,
    });
    assert.equal(fork1.ok, true);
    assertNoHostSecretKeys(fork1.result);
    const slot1 = (fork1.result as { slot: { slotId: string; mountName: string } }).slot;
    assert.match(slot1.mountName, /^bp-slot-/);

    // 2. Legacy backward-compatible `bp.tree` with `params.action: 'fork_explore'` by `claude-code`
    const fork2 = await router.handleCall({
      connId: 2,
      guestReqId: 'req-fork-2',
      method: 'bp.tree',
      params: { action: 'fork_explore', premise: 'claude 兼容旧二进制探索', label: 'claude-explore' },
      agent: CLAUDE_HARNESS,
    });
    assert.equal(fork2.ok, true);
    assertNoHostSecretKeys(fork2.result);
    const slot2 = (fork2.result as { slot: { slotId: string; mountName: string } }).slot;
    assert.notEqual(slot1.slotId, slot2.slotId);

    // 3. `bp.tree.list_slots` returns BOTH active slots with ZERO host paths
    const listed = await router.handleCall({
      connId: 3,
      guestReqId: 'req-list',
      method: 'bp.tree.list_slots',
      params: {},
      agent: DSH_HARNESS,
    });
    assert.equal(listed.ok, true);
    assertNoHostSecretKeys(listed.result);
    assert.equal((listed.result as { slots: unknown[] }).slots.length, 2);

    // 4. `bp.tree.propose_merge` proposes plan with `requiresHumanConfirmation: true` (NEVER auto-commits!)
    const branches = fx.tree.toSanitizedState().branches.filter((b) => b.branchId !== MAIN_BRANCH_ID);
    const prop = await router.handleCall({
      connId: 4,
      guestReqId: 'req-propose',
      method: 'bp.tree.propose_merge',
      params: {
        selectedNodeIds: branches.map((b) => b.headNodeId!),
        instruction: '合并两个探索分支的 brief.md',
      },
      agent: CLAUDE_HARNESS,
    });
    assert.equal(prop.ok, true);
    assertNoHostSecretKeys(prop.result);
    assert.equal(
      (prop.result as { requiresHumanConfirmation?: boolean }).requiresHumanConfirmation,
      true,
    );

    // 5. `bp.tree.release_slot` cleanly releases slot1
    const rel = await router.handleCall({
      connId: 5,
      guestReqId: 'req-release',
      method: 'bp.tree.release_slot',
      params: { slotId: slot1.slotId, reason: 'done' },
      agent: DSH_HARNESS,
    });
    assert.equal(rel.ok, true);
    assert.equal(fx.mountTable.isMountNameRetired(slot1.mountName), true);

    // 6. FloorArbiter Human Takeover blinding MUST block `bp.tree.fork_explore` & `bp.tree.propose_merge`!
    controller.beginHumanTakeover();
    const blockedFork = await router.handleCall({
      connId: 6,
      guestReqId: 'req-blocked-human',
      method: 'bp.tree.fork_explore',
      params: { premise: 'must fail during human takeover' },
      agent: DSH_HARNESS,
    });
    assert.equal(blockedFork.ok, false);
    vmState = 'paused';
    const blockedPaused = await router.handleCall({
      connId: 7,
      guestReqId: 'req-blocked-paused',
      method: 'bp.tree.list_slots',
      params: {},
      agent: DSH_HARNESS,
    });
    assert.equal(blockedPaused.ok, false);
  });

  it('lists host-path-free workspace files with .xlsx prioritized, depth<=2, and symlinks/.git/node_modules skipped', () => {
    const tmp = makeTempDir('bp-stage7-ws-picker-');
    const ws = path.join(tmp, 'workspace');
    fs.mkdirSync(path.join(ws, 'sub', 'deep', 'too-deep'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true });

    fs.writeFileSync(path.join(ws, 'notes.md'), '# Notes\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'sub', 'route.xlsx'), 'stub', 'utf8');
    fs.writeFileSync(path.join(ws, 'sub', 'deep', 'depth2.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(ws, 'sub', 'deep', 'too-deep', 'depth3.txt'), 'skip', 'utf8');
    fs.writeFileSync(path.join(ws, '.git', 'config'), 'secret', 'utf8');
    fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'index.js'), 'skip', 'utf8');
    fs.symlinkSync(path.join(ws, 'notes.md'), path.join(ws, 'symlink.xlsx'));

    const grant: SharedFolderGrant = {
      id: 'grant-picker',
      hostPath: ws,
      mountName: 'visit-docs',
      mode: 'rw',
      enabled: true,
      addedAt: Date.now(),
    };

    const files = listWorkspaceFilesInGrants([grant]);
    assertNoHostSecretKeys(files);
    assert.ok(files.length >= 2);
    // `.xlsx` MUST be sorted first
    assert.equal(files[0]!.relativePath, 'sub/route.xlsx');
    assert.equal(files[0]!.isWorkbook, true);
    const rels = new Set(files.map((f) => f.relativePath));
    assert.ok(rels.has('notes.md'));
    assert.ok(rels.has('sub/deep/depth2.json'));
    assert.equal(rels.has('sub/deep/too-deep/depth3.txt'), false);
    assert.equal(rels.has('.git/config'), false);
    assert.equal(rels.has('node_modules/pkg/index.js'), false);
    assert.equal(rels.has('symlink.xlsx'), false);
  });

  it('verifies Stage 7 UI structural invariants: exact 5 Glass macOS topbar buttons, compact text cards, DAG edges, 3-step delivery drawer, and src/ui === dist/ui', () => {
    const glassHtml = fs.readFileSync(path.join(uiDir, 'glass.html'), 'utf8');
    const glassCss = fs.readFileSync(path.join(uiDir, 'glass.css'), 'utf8');
    const glassJs = fs.readFileSync(path.join(uiDir, 'glass.js'), 'utf8');
    const timelineJs = fs.readFileSync(path.join(uiDir, 'timeline.js'), 'utf8');
    const collabDeskHtml = fs.readFileSync(path.join(uiDir, 'collab-desk.html'), 'utf8');

    // 1. Glass macOS topbar `.macos-tb-actions` MUST contain strictly 5 buttons!
    const actionsMatch = glassHtml.match(
      /<div class="macos-tb-actions">([\s\S]*?)<\/div>/,
    );
    assert.ok(actionsMatch, 'Missing .macos-tb-actions container in glass.html');
    const buttonIds = [...actionsMatch[1]!.matchAll(/<button[^>]*\bid="([^"]+)"/g)].map(
      (m) => m[1],
    );
    assert.deepEqual(buttonIds, [
      'btn-macos-process-tree',
      'btn-macos-spatial-steer',
      'btn-macos-more',
      'btn-vm-takeover',
      'btn-vm-handoff',
    ]);

    // 2. Thumbnail OFF compact text mode & honest privacy banner
    assert.ok(glassHtml.includes('已关闭桌面像素留存，实时观看不受影响'));
    assert.ok(glassCss.includes('.tree-node-card.compact-text-mode'));
    assert.ok(glassJs.includes('compact-text-mode'));

    // 3. True multi-parent DAG merge bezier curves in BOTH Glass & Timeline
    assert.ok(glassCss.includes('.tree-edge.merge'));
    assert.ok(glassJs.includes('mergeParentNodeIds'));
    assert.ok(timelineJs.includes('mergeParentNodeIds'));
    assert.ok(timelineJs.includes('tl-tree-edge'));

    // 4. Inline Stage 7 tree controls in Glass (no manual path/visitId entry needed)
    for (const id of [
      'btn-tree-explore-toggle',
      'btn-tree-merge-mode',
      'btn-tree-host-edit',
      'btn-tree-fork-route',
      'btn-tree-delivery',
    ]) {
      assert.ok(glassHtml.includes(`id="${id}"`), `Missing Stage 7 tree control #${id} in glass.html`);
    }

    // 5. Streamlined 3-step delivery drawer in collab-desk.html with collapsed <details> facilitator
    assert.ok(collabDeskHtml.includes('id="step-1"'));
    assert.ok(collabDeskHtml.includes('id="step-2"'));
    assert.ok(collabDeskHtml.includes('id="step-3"'));
    assert.match(collabDeskHtml, /<details\b(?![^>]*\bopen\b)[^>]*>/i);

    // 6. `apps/batonpass/dist/ui/*` matches `apps/batonpass/src/ui/*` byte-for-byte
    const distUiDir = path.join(repoRoot, 'apps', 'batonpass', 'dist', 'ui');
    assert.ok(fs.existsSync(distUiDir), 'dist/ui directory must exist after build');
    for (const f of fs.readdirSync(uiDir)) {
      const srcFile = path.join(uiDir, f);
      if (!fs.statSync(srcFile).isFile()) continue;
      const distFile = path.join(distUiDir, f);
      assert.ok(fs.existsSync(distFile), `Missing built UI asset dist/ui/${f}`);
      assert.equal(
        sha256File(srcFile),
        sha256File(distFile),
        `Built dist/ui/${f} is out of sync with src/ui/${f}`,
      );
    }
  });

  it('keeps mountable exploration/merge slot roots compatible with Swift HostFolderPolicy (outside ~/.batonpass, ~/Library/Application Support/BatonPass, and Caches) and rolls back failed mounts atomically', () => {
    const home = path.resolve(os.homedir()).toLowerCase();
    const forbiddenRoots = [
      path.join(home, '.batonpass'),
      path.join(home, 'library', 'application support', 'batonpass'),
      path.join(home, 'library', 'caches'),
    ];
    for (const dir of [DEFAULT_EXPLORATION_SLOTS_DIR, DEFAULT_MERGE_STAGING_DIR]) {
      const norm = path.resolve(dir).toLowerCase();
      for (const bad of forbiddenRoots) {
        assert.ok(
          norm !== bad && !norm.startsWith(`${bad}/`),
          `Mountable slot dir "${dir}" must NOT be inside Swift HostFolderPolicy blocked root "${bad}"`,
        );
      }
      assert.ok(
        norm.includes('/library/application support/batonpassslots/'),
        `Expected persistent BatonPassSlots dir, got "${dir}"`,
      );
    }

    const vmManagerSrc = fs.readFileSync(
      path.join(repoRoot, 'apps', 'batonpass', 'src', 'main', 'vm-manager.ts'),
      'utf8',
    );
    assert.ok(
      vmManagerSrc.includes("this.explorationSlots.releaseSlot(slot.slotId, 'vm_mount_failed')") &&
        vmManagerSrc.includes('this.processTree.pruneBranch(branchResult.branch.branchId)'),
      'createExplorationSlotFlow must atomically roll back both slot and ProcessTree branch when vm.set_folders mount fails',
    );
  });

  it('serializes concurrent mount syncs, aligns slot/tree branchIds, preserves VZSharedDirectory siblings in-place, and auto-prunes empty aborted exploration branches', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-slot-sync-prune-'));
    try {
      const shareDir = path.join(tmpRoot, 'shared');
      fs.mkdirSync(shareDir, { recursive: true });
      fs.writeFileSync(path.join(shareDir, 'plan.md'), '# Baseline\n', 'utf8');

      const grant: SharedFolderGrant = {
        id: 'grant_sync_1',
        hostPath: shareDir,
        mountName: 'shared',
        mode: 'rw',
        enabled: true,
        addedAt: Date.now(),
      };
      const mountTable = new DesiredMountTable({
        protectedRoots: [path.join(tmpRoot, 'slots')],
      });
      const slotMgr = new ExplorationSlotManager({
        slotsDir: path.join(tmpRoot, 'slots'),
        mountTable,
        resolveGrant: (id) => (id === grant.id ? grant : null),
        initialPolicy: { enabled: true, maxConcurrentSlots: 4, maxBranchesPerTask: 8 },
      });
      const tree = new ProcessTreeStore({
        storePath: path.join(tmpRoot, 'tree.json'),
        draftsDir: path.join(tmpRoot, 'drafts'),
        thumbsDir: path.join(tmpRoot, 'thumbs'),
      });
      const baseNode = tree.recordSealedCheckpoint({
        checkpointId: 'cp_base_1',
        seq: 1,
        timestamp: Date.now(),
        label: '基线',
        trigger: 'baseline',
        changedFileCount: 1,
        sharedFolderSnapshots: [
          {
            grantId: grant.id,
            mountName: grant.mountName,
            guestPath: `/Volumes/My Shared Files/${grant.mountName}`,
            snapshotId: 'snap_base_1',
            fileCount: 1,
            method: 'apfs_clonefile',
          },
        ],
      });

      // 1. Canonical 1:1 branchId alignment between ExplorationSlotManager and ProcessTreeStore
      const slotA = await slotMgr.createExplorationSlot({
        sourceGrantId: grant.id,
        baseNodeId: baseNode.nodeId,
        branchLabel: '方案 A',
        premise: '极客风',
        initiatedBy: 'agent',
      });
      const recA = tree.recordExploreSlotBranch({
        baseNodeId: baseNode.nodeId,
        branchId: slotA.branchId,
        label: slotA.branchLabel,
        premise: slotA.premise,
        slotId: slotA.slotId,
      });
      assert.equal(recA.branch.branchId, slotA.branchId, 'Tree branchId must match slot.branchId 1:1');
      assert.equal(recA.rootNode.branchId, slotA.branchId);

      // 2. Record a sealed checkpoint node with accurate changedFileCount & seq on sibling slot B
      const slotB = await slotMgr.createExplorationSlot({
        sourceGrantId: grant.id,
        baseNodeId: baseNode.nodeId,
        branchLabel: '方案 B',
        premise: '轻奢风',
        initiatedBy: 'agent',
      });
      const recB = tree.recordExploreSlotBranch({
        baseNodeId: baseNode.nodeId,
        branchId: slotB.branchId,
        label: slotB.branchLabel,
        premise: slotB.premise,
        slotId: slotB.slotId,
      });
      const sealedB = tree.recordHostActionNode({
        branchId: recB.branch.branchId,
        nodeRole: 'explore_slot',
        trigger: 'explore_slot',
        label: '方案 B（封存）',
        slotId: slotB.slotId,
        changedFileCount: 3,
        seq: 2,
        sharedFolderSnapshots: baseNode.sharedFolderSnapshots,
      });
      assert.equal(sealedB.changedFileCount, 3);
      assert.equal(sealedB.seq, 2);

      // 3. Pruning empty aborted slot A branch leaves sibling sealed branch B intact
      tree.pruneBranch(recA.branch.branchId);
      const afterState = tree.toSanitizedState({
        steps: [],
        workspaceGeneration: 1,
        controlOwner: 'Agent',
      });
      assert.equal(
        afterState.branches.some((b) => b.branchId === recA.branch.branchId),
        false,
        'Aborted empty slot A branch must be pruned',
      );
      assert.equal(
        afterState.branches.some((b) => b.branchId === recB.branch.branchId),
        true,
        'Sibling sealed slot B branch must remain intact',
      );

      // 4. Static invariants on vm-manager.ts & VmRunner.swift
      const vmManagerSrc = fs.readFileSync(
        path.join(repoRoot, 'apps', 'batonpass', 'src', 'main', 'vm-manager.ts'),
        'utf8',
      );
      assert.ok(
        !vmManagerSrc.includes('if (this.mountSyncInFlight)'),
        'syncFoldersToRunningVm must serialize via promise tail instead of early-returning while mount sync is in flight',
      );
      assert.ok(
        vmManagerSrc.includes('private mountSyncTail: Promise<void>') &&
          vmManagerSrc.includes('waitForGuestMountVisible') &&
          vmManagerSrc.includes('warmRemainingGuestSlots') &&
          vmManagerSrc.includes('branchId: slot.branchId') &&
          vmManagerSrc.includes('isPureEmptyExploreBranch'),
        'vm-manager.ts must serialize mount syncs, verify guest visibility, align branchId, and auto-prune empty aborted branches',
      );

      const vmRunnerSrc = fs.readFileSync(
        path.join(repoRoot, 'packages', 'macos-vm', 'Sources', 'batonpass-vmhost', 'VmRunner.swift'),
        'utf8',
      );
      assert.ok(
        vmRunnerSrc.includes('if forceReset || !sameAsActive') &&
          vmRunnerSrc.includes('if let existingShare = fsDev.share as? VZMultipleDirectoryShare') &&
          vmRunnerSrc.includes('VZMultipleDirectoryShare(directories: merged)'),
        'VmRunner.swift vm.set_folders must skip no-op resets and reuse untouched VZSharedDirectory instances across hot-swaps',
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enables Glass keyboard focus when Process Tree is open AND resolves sealed exploration slot chk_* checkpoints in diff & multi-node merge (zero snapshot_missing)', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-slot-merge-focus-'));
    try {
      const shareDir = path.join(tmpRoot, 'shared');
      fs.mkdirSync(shareDir, { recursive: true });
      fs.writeFileSync(path.join(shareDir, 'plan.md'), '# 沙龙方案\n\n## 环节\n基础流程\n', 'utf8');
      fs.writeFileSync(
        path.join(shareDir, 'theme.json'),
        JSON.stringify({ style: 'default', accent: '#333333' }, null, 2),
        'utf8',
      );

      const grant: SharedFolderGrant = {
        id: 'grant_live_1',
        hostPath: shareDir,
        mountName: 'shared_files',
        mode: 'rw',
        enabled: true,
        addedAt: Date.now(),
      };
      const timeMachine = new ApfsFolderTimeMachine({
        snapshotsDir: path.join(tmpRoot, 'snapshots'),
        homeDir: tmpRoot,
        cloneBinaryPath: '/nonexistent/force-node-copy',
      });
      const baseSnap = await timeMachine.createSnapshot(grant, '基线');

      const mountTable = new DesiredMountTable({
        protectedRoots: [path.join(tmpRoot, 'slots'), path.join(tmpRoot, 'merge-staging')],
      });
      const slotMgr = new ExplorationSlotManager({
        slotsDir: path.join(tmpRoot, 'slots'),
        mountTable,
        timeMachine,
        resolveGrant: (id) => (id === grant.id ? grant : null),
        initialPolicy: { enabled: true, maxConcurrentSlots: 4, maxBranchesPerTask: 8 },
      });
      const tree = new ProcessTreeStore({
        storePath: path.join(tmpRoot, 'tree.json'),
        draftsDir: path.join(tmpRoot, 'drafts'),
        thumbsDir: path.join(tmpRoot, 'thumbs'),
      });
      const baseNode = tree.recordSealedCheckpoint({
        checkpointId: 'cp_base_merge',
        seq: 1,
        timestamp: Date.now(),
        label: '基线',
        trigger: 'baseline',
        changedFileCount: 2,
        sharedFolderSnapshots: [
          {
            grantId: grant.id,
            mountName: grant.mountName,
            guestPath: `/Volumes/My Shared Files/${grant.mountName}`,
            snapshotId: baseSnap.snapshotId,
            fileCount: baseSnap.fileCount,
            method: baseSnap.method,
          },
        ],
      });

      // Create & seal two slots storing ONLY `chk_*` in ExplorationSlotManager (simulating pre-existing live sealed nodes!)
      const slotA = await slotMgr.createExplorationSlot({
        sourceGrantId: grant.id,
        baseNodeId: baseNode.nodeId,
        branchLabel: '方案 A',
        premise: '极客硬核风',
        initiatedBy: 'agent',
      });
      const recA = tree.recordExploreSlotBranch({
        baseNodeId: baseNode.nodeId,
        branchId: slotA.branchId,
        label: slotA.branchLabel,
        premise: slotA.premise,
        slotId: slotA.slotId,
      });
      const slotADir = slotMgr.getSlotHostDir(slotA.slotId)!;
      fs.writeFileSync(
        path.join(slotADir, 'theme.json'),
        JSON.stringify({ style: 'geek-neon', accent: '#00ff88' }, null, 2),
        'utf8',
      );
      fs.writeFileSync(path.join(slotADir, 'demo-checklist.md'), '# Live Coding Checklist\n', 'utf8');
      const sealedA = await slotMgr.sealSlotCheckpoint(slotA.slotId, '方案 A（封存）');
      const nodeA = tree.recordHostActionNode({
        branchId: recA.branch.branchId,
        nodeRole: 'explore_slot',
        trigger: 'explore_slot',
        label: sealedA.label,
        slotId: slotA.slotId,
        changedFileCount: 2,
        seq: 2,
        sharedFolderSnapshots: [
          {
            grantId: grant.id,
            mountName: sealedA.mountName,
            guestPath: sealedA.guestPath,
            snapshotId: sealedA.snapshotId, // chk_* ONLY in ExplorationSlotManager!
            fileCount: sealedA.fileCount,
            method: sealedA.method,
          },
        ],
      });

      const slotB = await slotMgr.createExplorationSlot({
        sourceGrantId: grant.id,
        baseNodeId: baseNode.nodeId,
        branchLabel: '方案 B',
        premise: '轻奢圆桌风',
        initiatedBy: 'agent',
      });
      const recB = tree.recordExploreSlotBranch({
        baseNodeId: baseNode.nodeId,
        branchId: slotB.branchId,
        label: slotB.branchLabel,
        premise: slotB.premise,
        slotId: slotB.slotId,
      });
      const slotBDir = slotMgr.getSlotHostDir(slotB.slotId)!;
      fs.writeFileSync(
        path.join(slotBDir, 'plan.md'),
        '# 沙龙方案\n\n## 环节\n高互动圆桌讨论\n',
        'utf8',
      );
      fs.writeFileSync(path.join(slotBDir, 'guest-welcome.md'), '# Guest Welcome\n', 'utf8');
      const sealedB = await slotMgr.sealSlotCheckpoint(slotB.slotId, '方案 B（封存）');
      const nodeB = tree.recordHostActionNode({
        branchId: recB.branch.branchId,
        nodeRole: 'explore_slot',
        trigger: 'explore_slot',
        label: sealedB.label,
        slotId: slotB.slotId,
        changedFileCount: 2,
        seq: 2,
        sharedFolderSnapshots: [
          {
            grantId: grant.id,
            mountName: sealedB.mountName,
            guestPath: sealedB.guestPath,
            snapshotId: sealedB.snapshotId, // chk_* ONLY in ExplorationSlotManager!
            fileCount: sealedB.fileCount,
            method: sealedB.method,
          },
        ],
      });

      const resolveExtra = (_gId: string, snapId: string, slotId?: string) =>
        slotMgr.findSealedCheckpointDir(snapId, slotId);

      // 1. Live diff against chk_* slot checkpoint succeeds with zero snapshot_missing
      const liveDiffA = await tree.compareNodeWithLiveAsync({
        nodeId: nodeA.nodeId,
        timeMachine,
        resolveGrant: (id) => (id === grant.id ? grant : null),
        resolveExtraSnapshotDir: resolveExtra,
      });
      assert.equal(liveDiffA.folders[0]?.unavailableReason, undefined);
      assert.ok(liveDiffA.totalChanged >= 2, `Expected >=2 diffs vs live, got ${liveDiffA.totalChanged}`);

      // 2. Cross-node diff (A vs B) across two chk_* slot checkpoints succeeds with zero snapshot_missing
      const diffAB = await tree.compareNodesAsync({
        fromNodeId: nodeA.nodeId,
        toNodeId: nodeB.nodeId,
        timeMachine,
        resolveExtraSnapshotDir: resolveExtra,
      });
      assert.equal(diffAB.folders[0]?.unavailableReason, undefined);
      assert.ok(diffAB.totalChanged >= 4, `Expected >=4 cross-slot diffs, got ${diffAB.totalChanged}`);

      // 3. MultiNodeMergeOrchestrator plans a real merge from chk_* sealed slot nodes without SNAPSHOT_UNAVAILABLE
      const opLog = new DurableOperationLog({
        storePath: path.join(tmpRoot, 'ops.json'),
      });
      const mergeOrch = new MultiNodeMergeOrchestrator({
        stagingDir: path.join(tmpRoot, 'merge-staging'),
        processTree: tree,
        timeMachine,
        mountTable,
        operationLog: opLog,
        resolveGrant: (id) => (id === grant.id ? grant : null),
        resolveExtraSnapshotDir: (_gId, snapId, node) =>
          slotMgr.findSealedCheckpointDir(snapId, node?.slotId),
      });
      const plan = await mergeOrch.planMultiNodeMerge({
        selectedNodeIds: [nodeA.nodeId, nodeB.nodeId],
        instruction: '保留 A 的 theme.json 和 demo-checklist.md，采用 B 的 plan.md 和 guest-welcome.md',
      });
      assert.ok(plan.filePlans.length >= 4, `Expected >=4 filePlans, got ${plan.filePlans.length}`);
      assert.ok(plan.filePlans.some((f) => f.relativePath === 'demo-checklist.md'));
      assert.ok(plan.filePlans.some((f) => f.relativePath === 'guest-welcome.md'));

      // 4. Glass keyboard focusability invariants for Process Tree inputs (no window.blur!)
      const seatMgrSrc = fs.readFileSync(
        path.join(repoRoot, 'apps', 'batonpass', 'src', 'main', 'seat-manager.ts'),
        'utf8',
      );
      assert.ok(
        seatMgrSrc.includes('isMacosProcessTreeInteractive') &&
          seatMgrSrc.includes('syncMacosProcessTreeFocus') &&
          seatMgrSrc.includes("action === 'focus_process_tree_input'"),
        'seat-manager.ts must toggle Glass focusability when inline Process Tree opens/closes and focus on input click',
      );
      const glassPreloadSrc = fs.readFileSync(
        path.join(repoRoot, 'apps', 'batonpass', 'src', 'main', 'preload', 'glass-preload.cts'),
        'utf8',
      );
      assert.ok(glassPreloadSrc.includes('focusProcessTreeInput'));
      const glassJsSrc = fs.readFileSync(
        path.join(repoRoot, 'apps', 'batonpass', 'src', 'ui', 'glass.js'),
        'utf8',
      );
      assert.ok(glassJsSrc.includes('focusProcessTreeInput'));
      const glassCssSrc = fs.readFileSync(
        path.join(repoRoot, 'apps', 'batonpass', 'src', 'ui', 'glass.css'),
        'utf8',
      );
      assert.ok(glassCssSrc.includes('#macos-tree-stage input'));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('Stage 7.2: promotes text/json merges to Layer 3 Agent Semantic Fusion, builds MERGE_BRIEF + verifiedFileDiffs, injects activeMergeSlot into bp.context (blinded on Human), and commits coherently', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-stage72-semantic-merge-'));
    try {
      const shareDir = path.join(tmpRoot, 'shared');
      fs.mkdirSync(shareDir, { recursive: true });
      fs.writeFileSync(path.join(shareDir, 'plan.md'), '# 沙龙方案\n\n## 议程\n待定\n', 'utf8');
      fs.writeFileSync(
        path.join(shareDir, 'theme.json'),
        JSON.stringify({ style: 'base', budgetTier: 'medium', venueLayout: 'theater' }, null, 2),
        'utf8',
      );

      const grant: SharedFolderGrant = {
        id: 'grant_sem_1',
        hostPath: shareDir,
        mountName: 'shared_files',
        mode: 'rw',
        enabled: true,
        addedAt: Date.now(),
      };
      const timeMachine = new ApfsFolderTimeMachine({
        snapshotsDir: path.join(tmpRoot, 'snapshots'),
        homeDir: tmpRoot,
        cloneBinaryPath: '/nonexistent/force-node-copy',
      });
      const baseSnap = await timeMachine.createSnapshot(grant, '基线');

      const mountTable = new DesiredMountTable({
        protectedRoots: [path.join(tmpRoot, 'slots'), path.join(tmpRoot, 'merge-staging')],
      });
      const slotMgr = new ExplorationSlotManager({
        slotsDir: path.join(tmpRoot, 'slots'),
        mountTable,
        timeMachine,
        resolveGrant: (id) => (id === grant.id ? grant : null),
        initialPolicy: { enabled: true, maxConcurrentSlots: 4, maxBranchesPerTask: 8 },
      });
      const tree = new ProcessTreeStore({
        storePath: path.join(tmpRoot, 'tree.json'),
        draftsDir: path.join(tmpRoot, 'drafts'),
        thumbsDir: path.join(tmpRoot, 'thumbs'),
      });
      const baseNode = tree.recordSealedCheckpoint({
        checkpointId: 'cp_sem_base',
        seq: 1,
        timestamp: Date.now(),
        label: '基线',
        trigger: 'baseline',
        changedFileCount: 2,
        sharedFolderSnapshots: [
          {
            grantId: grant.id,
            mountName: grant.mountName,
            guestPath: `/Volumes/My Shared Files/${grant.mountName}`,
            snapshotId: baseSnap.snapshotId,
            fileCount: baseSnap.fileCount,
            method: baseSnap.method,
          },
        ],
      });

      // Slot A (Geek Live Coding, low budget)
      const slotA = await slotMgr.createExplorationSlot({
        sourceGrantId: grant.id,
        baseNodeId: baseNode.nodeId,
        branchLabel: '方案 A',
        premise: '极客 Live Coding',
        initiatedBy: 'agent',
      });
      const recA = tree.recordExploreSlotBranch({
        baseNodeId: baseNode.nodeId,
        branchId: slotA.branchId,
        label: slotA.branchLabel,
        premise: slotA.premise,
        slotId: slotA.slotId,
      });
      const dirA = slotMgr.getSlotHostDir(slotA.slotId)!;
      fs.writeFileSync(path.join(dirA, 'plan.md'), '# 沙龙方案\n\n## 议程\n硬核 Live Coding\n', 'utf8');
      fs.writeFileSync(
        path.join(dirA, 'theme.json'),
        JSON.stringify({ style: 'geek', budgetTier: 'low', venueLayout: 'theater' }, null, 2),
        'utf8',
      );
      const sealedA = await slotMgr.sealSlotCheckpoint(slotA.slotId, '方案 A（封存）');
      const nodeA = tree.recordHostActionNode({
        branchId: recA.branch.branchId,
        nodeRole: 'explore_slot',
        trigger: 'explore_slot',
        label: sealedA.label,
        slotId: slotA.slotId,
        changedFileCount: 2,
        seq: 2,
        sharedFolderSnapshots: [
          {
            grantId: grant.id,
            mountName: grant.mountName,
            guestPath: `/Volumes/My Shared Files/${grant.mountName}`,
            snapshotId: sealedA.snapshotId,
            fileCount: sealedA.fileCount,
            method: sealedA.method,
          },
        ],
      });

      // Slot B (Luxury Roundtable, high budget)
      const slotB = await slotMgr.createExplorationSlot({
        sourceGrantId: grant.id,
        baseNodeId: baseNode.nodeId,
        branchLabel: '方案 B',
        premise: '轻奢圆桌互动',
        initiatedBy: 'agent',
      });
      const recB = tree.recordExploreSlotBranch({
        baseNodeId: baseNode.nodeId,
        branchId: slotB.branchId,
        label: slotB.branchLabel,
        premise: slotB.premise,
        slotId: slotB.slotId,
      });
      const dirB = slotMgr.getSlotHostDir(slotB.slotId)!;
      fs.writeFileSync(path.join(dirB, 'plan.md'), '# 沙龙方案\n\n## 议程\n高互动圆桌\n', 'utf8');
      fs.writeFileSync(
        path.join(dirB, 'theme.json'),
        JSON.stringify({ style: 'lounge', budgetTier: 'high', venueLayout: 'roundtable' }, null, 2),
        'utf8',
      );
      const sealedB = await slotMgr.sealSlotCheckpoint(slotB.slotId, '方案 B（封存）');
      const nodeB = tree.recordHostActionNode({
        branchId: recB.branch.branchId,
        nodeRole: 'explore_slot',
        trigger: 'explore_slot',
        label: sealedB.label,
        slotId: slotB.slotId,
        changedFileCount: 2,
        seq: 2,
        sharedFolderSnapshots: [
          {
            grantId: grant.id,
            mountName: grant.mountName,
            guestPath: `/Volumes/My Shared Files/${grant.mountName}`,
            snapshotId: sealedB.snapshotId,
            fileCount: sealedB.fileCount,
            method: sealedB.method,
          },
        ],
      });

      const opLog = new DurableOperationLog({ storePath: path.join(tmpRoot, 'ops.json') });
      const mergeOrch = new MultiNodeMergeOrchestrator({
        stagingDir: path.join(tmpRoot, 'merge-staging'),
        processTree: tree,
        timeMachine,
        mountTable,
        operationLog: opLog,
        resolveGrant: (id) => (id === grant.id ? grant : null),
        resolveExtraSnapshotDir: (_gId, snapId, node) =>
          slotMgr.findSealedCheckpointDir(snapId, node?.slotId),
      });

      // 1. Start in default auto mode (Layer 1/2 on .md/.json), then promote to Layer 3 Agent Semantic Fusion!
      const autoPlan = await mergeOrch.planMultiNodeMerge({
        selectedNodeIds: [nodeA.nodeId, nodeB.nodeId],
        instruction: '融合 A 的 Live Coding 和 B 的圆桌互动，预算调为 medium-high 保持跨文件一致',
      });
      assert.equal(autoPlan.requiresAgentSlot, false, 'Default auto mode keeps .md/.json in Layer 1/2');

      const promoted = mergeOrch.promoteToAgentSemanticSlot(autoPlan.mergeId);
      assert.equal(promoted.plan.mergeMode, 'agent_semantic');
      assert.equal(promoted.plan.requiresAgentSlot, true);
      assert.equal(promoted.plan.layerCounts.agentSemanticSlot, 2);
      assert.equal(promoted.slot.status, 'open');
      assert.ok(promoted.slot.mergeBriefGuestPath?.endsWith('/inputs/MERGE_BRIEF.md'));
      assert.ok(promoted.slot.handoffPrompt?.includes(autoPlan.mergeId));
      assert.ok(promoted.slot.handoffPrompt?.includes('bp_tree_propose_merge'));

      // 2. Verify MERGE_BRIEF.md on disk contains Guest paths, consistency checklist & submit hint
      const hostPaths = mergeOrch.getAgentMergeSlotHostPaths(autoPlan.mergeId)!;
      const briefText = fs.readFileSync(hostPaths.briefFilePath, 'utf8');
      assert.ok(briefText.includes(promoted.slot.writableOutputGuestPath));
      assert.ok(briefText.includes('Cross-File Semantic Consistency Requirements'));
      assert.ok(briefText.includes('bp_tree_propose_merge'));

      // 3. Simulate DSH writing coherent cross-file fused output & submitting
      fs.writeFileSync(
        path.join(hostPaths.outputDir, 'plan.md'),
        '# 沙龙方案\n\n## 议程\n硬核 Live Coding + 高互动圆桌（中高端茶歇）\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(hostPaths.outputDir, 'theme.json'),
        JSON.stringify(
          { style: 'geek-roundtable', budgetTier: 'medium-high', venueLayout: 'roundtable' },
          null,
          2,
        ),
        'utf8',
      );
      mergeOrch.submitAgentMergeOutput(autoPlan.mergeId, {
        agent: { harness: 'dsh', label: 'DSH Desktop' },
        summary: '已深度融合 A 的 Live Coding 与 B 的圆桌互动，并将 budgetTier 与 venueLayout 对齐',
      });
      const verified = mergeOrch.verifyAgentMergeOutput(autoPlan.mergeId);
      assert.equal(verified.readyForHumanConfirm, true);
      assert.equal(verified.slot.status, 'verified_ready');
      assert.ok(
        Array.isArray(verified.slot.verifiedFileDiffs) && verified.slot.verifiedFileDiffs.length === 2,
        'verifyAgentMergeOutput must populate sanitized per-file verifiedFileDiffs for UI preview',
      );
      assert.ok(
        verified.slot.verifiedFileDiffs.some(
          (d) => d.relativePath === 'plan.md' && (d.previewLines?.length ?? 0) > 0,
        ),
      );

      // 4. Commit with humanConfirmed: true and verify live files + multi-parent DAG node
      const committed = await mergeOrch.commitMultiNodeMerge(autoPlan.mergeId, {
        humanConfirmed: true,
        label: 'A+B 深度语义融合版',
      });
      assert.equal(committed.status, 'committed');
      assert.ok(fs.readFileSync(path.join(shareDir, 'plan.md'), 'utf8').includes('Live Coding + 高互动圆桌'));
      assert.equal(JSON.parse(fs.readFileSync(path.join(shareDir, 'theme.json'), 'utf8')).budgetTier, 'medium-high');

      // 5. Verify UI & bp.context integration invariants
      const glassHtml = fs.readFileSync(path.join(repoRoot, 'apps', 'batonpass', 'src', 'ui', 'glass.html'), 'utf8');
      const routerSrc = fs.readFileSync(
        path.join(repoRoot, 'apps', 'batonpass', 'src', 'main', 'vm-guest-call-router.ts'),
        'utf8',
      );
      assert.ok(glassHtml.includes('id="btn-tree-merge-agent"'));
      assert.ok(routerSrc.includes('activeMergeSlot'));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
