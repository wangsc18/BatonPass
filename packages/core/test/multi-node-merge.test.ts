import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type {
  MultiNodeSelectedRef,
  SharedFolderGrant,
  VmTimelineCheckpoint,
} from '@batonpass/protocol';
import { ApfsFolderTimeMachine } from '../src/apfs-clone.js';
import { HumanDecisionStore } from '../src/human-decisions.js';
import { DesiredMountTable } from '../src/mount-table.js';
import {
  backfillMultiNodeMergeView,
  createMultiNodeMergeStartupVerifier,
  isMultiNodeMergeIntent,
  MultiNodeMergeError,
  MultiNodeMergeOrchestrator,
  parseNaturalLanguageMergeDirective,
  reconcileMultiNodeMergeRecovery,
  sanitizeMultiNodeMergePlanForPublic,
  verifyMultiNodeMergeIntent,
} from '../src/multi-node-merge.js';
import { DurableOperationLog } from '../src/operation-log.js';
import { MAIN_BRANCH_ID, ProcessTreeStore } from '../src/process-tree.js';
import {
  buildZipBuffer,
  DEFAULT_VISIT_TEMPLATE_V1,
  DEFAULT_VISIT_TEMPLATE_V2,
  parseTemplateWorkbook,
  writeTemplateWorkbook,
} from '../src/spreadsheet-template.js';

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

const tmpDirsToClean: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirsToClean.push(dir);
  return dir;
}

function makeWritableRecursive(dir: string): void {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      fs.chmodSync(dir, 0o700);
      for (const name of fs.readdirSync(dir)) {
        makeWritableRecursive(path.join(dir, name));
      }
    } else if (st.isFile()) {
      fs.chmodSync(dir, 0o600);
    }
  } catch {
    // ignore cleanup prep errors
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
      companyName: '公司 A',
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
      companyName: '公司 B',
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

function writeWorkbookV2(filePath: string, rows: Array<Record<string, string>>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const headers = CANONICAL_HEADERS.map((c) => DEFAULT_VISIT_TEMPLATE_V2.canonicalToHeader[c]!);
  writeTemplateWorkbook(filePath, {
    sheetName: 'Visits',
    headers,
    rows,
    mapping: DEFAULT_VISIT_TEMPLATE_V2,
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

function writeFormulaXlsx(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '</Types>';
  const rels =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';
  const wbRels =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '</Relationships>';
  const workbook =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets><sheet name="Visits" sheetId="1" r:id="rId1"/></sheets></workbook>';
  const sheet =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    '<row r="1">' +
    '<c r="A1" t="inlineStr"><is><t>visitId</t></is></c>' +
    '<c r="B1" t="inlineStr"><is><t>companyId</t></is></c>' +
    '<c r="C1" t="inlineStr"><is><t>quoteAmount</t></is></c>' +
    '</row>' +
    '<row r="2">' +
    '<c r="A2" t="inlineStr"><is><t>V17</t></is></c>' +
    '<c r="B2" t="inlineStr"><is><t>company-a</t></is></c>' +
    '<c r="C2"><f>100000+20000</f><v>120000</v></c>' +
    '</row>' +
    '</sheetData></worksheet>';

  const zip = buildZipBuffer([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rels, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbook, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(wbRels, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet, 'utf8') },
  ]);
  fs.writeFileSync(filePath, zip);
}

interface WorkspaceFixture {
  rootDir: string;
  homeDir: string;
  logDir: string;
  workspaceDir: string;
  snapshotsDir: string;
  stagingDir: string;
  tree: ProcessTreeStore;
  timeMachine: ApfsFolderTimeMachine;
  mountTable: DesiredMountTable;
  operationLog: DurableOperationLog;
  decisions: HumanDecisionStore;
  grant: SharedFolderGrant;
  sealCheckpoint: (
    branchId: string,
    label: string,
    seq: number,
    agent?: { agentId: string; harness: string; label?: string },
  ) => Promise<{ nodeId: string; snapshotId: string }>;
}

async function createWorkspaceFixture(prefix: string): Promise<WorkspaceFixture> {
  const rootDir = fs.realpathSync(makeTempDir(prefix));
  const homeDir = path.join(rootDir, 'home');
  const batonDir = path.join(homeDir, '.batonpass');
  const workspaceDir = path.join(homeDir, 'Workspaces', 'visit-project');
  const snapshotsDir = path.join(batonDir, 'snapshots');
  const stagingDir = path.join(batonDir, 'merge-staging');
  const treeStorePath = path.join(batonDir, 'process-tree.json');
  const logDir = path.join(batonDir, 'oplog');
  const decisionsPath = path.join(batonDir, 'human-decisions.json');

  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(batonDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(snapshotsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });

  const grant: SharedFolderGrant = {
    id: 'grant_visit_demo',
    hostPath: fs.realpathSync(workspaceDir),
    mountName: 'VisitProject',
    mode: 'rw',
    enabled: true,
    addedAt: 1_700_000_000_000,
  };

  let clock = 1_700_000_000_000;
  const now = () => {
    clock += 1000;
    return clock;
  };

  const timeMachine = new ApfsFolderTimeMachine({
    snapshotsDir,
    homeDir,
    maxSnapshotsPerGrant: 32,
  });
  const tree = new ProcessTreeStore({
    storePath: treeStorePath,
    draftsDir: path.join(batonDir, 'drafts'),
    thumbsDir: path.join(batonDir, 'thumbs'),
    now,
  });
  const mountTable = new DesiredMountTable({
    homeDir,
    protectedRoots: [stagingDir, snapshotsDir],
    now,
  });
  mountTable.syncUserShares([
    {
      mountName: grant.mountName,
      hostPath: grant.hostPath,
      readOnly: false,
      grantId: grant.id,
    },
  ]);

  const operationLog = new DurableOperationLog({ logDir, now });
  const decisions = new HumanDecisionStore({ storePath: decisionsPath, now });

  const sealCheckpoint = async (
    branchId: string,
    label: string,
    seq: number,
    agent?: { agentId: string; harness: string; label?: string },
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
      changedFileCount: 1,
    };
    const node = tree.recordSealedCheckpoint(cp, { branchId, agent });
    return { nodeId: node.nodeId, snapshotId: snap.snapshotId };
  };

  return {
    rootDir,
    homeDir,
    logDir,
    workspaceDir: grant.hostPath,
    snapshotsDir,
    stagingDir,
    tree,
    timeMachine,
    mountTable,
    operationLog,
    decisions,
    grant,
    sealCheckpoint,
  };
}

describe('Stage 7 · MultiNodeMergeOrchestrator & Natural-Language Directive Parser', () => {
  it('1. parses Chinese & English 3-node natural-language merge directives accurately and auditably', () => {
    const selectedNodes: MultiNodeSelectedRef[] = [
      {
        alias: 'A',
        nodeId: 'node_a_001',
        branchId: 'br_main',
        branchLabel: '主线方案',
        nodeLabel: '压缩版报价',
        harnessLabel: 'dsh',
      },
      {
        alias: 'B',
        nodeId: 'node_b_002',
        branchId: 'br_walk',
        branchLabel: '步行优先路线',
        nodeLabel: '楼后快步版',
        harnessLabel: 'claude-code',
      },
      {
        alias: 'C',
        nodeId: 'node_c_003',
        branchId: 'br_theme',
        branchLabel: '视觉优化支线',
        nodeLabel: '深色主题版',
        harnessLabel: 'codex',
      },
    ];
    const availablePaths = [
      'slides/cover.pptx',
      '路线.xlsx',
      'README.md',
      'config.json',
      'deck/proposal.pptx',
    ];

    // 1a. Classic mixed Chinese multi-clause directive with aliases, stems, prefer & exclude
    const cnRules = parseNaturalLanguageMergeDirective(
      '保留 A 的封面和到达时间，取 B 的步行段，不要 C 的备注；方案乙的引言保留，但是节点A的价格不要，使用分支C的config.json中的theme',
      selectedNodes,
      availablePaths,
    );
    assert.equal(cnRules.length, 6);

    assert.equal(cnRules[0]!.targetAlias, 'A');
    assert.equal(cnRules[0]!.targetNodeId, 'node_a_001');
    assert.equal(cnRules[0]!.intent, 'prefer');
    assert.ok(cnRules[0]!.fileKeywords.includes('slides/cover.pptx'));
    assert.ok(cnRules[0]!.fieldKeywords.includes('到达时间'));

    assert.equal(cnRules[1]!.targetAlias, 'B');
    assert.equal(cnRules[1]!.intent, 'prefer');
    assert.ok(cnRules[1]!.fieldKeywords.includes('步行段'));

    assert.equal(cnRules[2]!.targetAlias, 'C');
    assert.equal(cnRules[2]!.intent, 'exclude');
    assert.ok(cnRules[2]!.fieldKeywords.includes('备注'));

    assert.equal(cnRules[3]!.targetAlias, 'B'); // 方案乙 -> B
    assert.equal(cnRules[3]!.intent, 'prefer');
    assert.ok(cnRules[3]!.fieldKeywords.includes('引言'));

    assert.equal(cnRules[4]!.targetAlias, 'A'); // 节点A -> A
    assert.equal(cnRules[4]!.intent, 'exclude');
    assert.ok(cnRules[4]!.fieldKeywords.includes('价格'));

    assert.equal(cnRules[5]!.targetAlias, 'C'); // 分支C -> C
    assert.equal(cnRules[5]!.intent, 'prefer');
    assert.ok(cnRules[5]!.fileKeywords.includes('config.json'));
    assert.ok(cnRules[5]!.fieldKeywords.includes('theme'));

    // 1b. Real branchLabel, nodeLabel, nodeId, and file category matching (`ppt`)
    const labelRules = parseNaturalLanguageMergeDirective(
      '采用 步行优先路线 的 README.md，保留 node_c_003 的 ppt，忽略 压缩版报价 的价格',
      selectedNodes,
      availablePaths,
    );
    assert.equal(labelRules.length, 3);
    assert.equal(labelRules[0]!.targetNodeId, 'node_b_002');
    assert.ok(labelRules[0]!.fileKeywords.includes('README.md'));
    assert.equal(labelRules[1]!.targetNodeId, 'node_c_003');
    assert.ok(labelRules[1]!.fileKeywords.includes('deck/proposal.pptx'));
    assert.equal(labelRules[2]!.targetNodeId, 'node_a_001');
    assert.equal(labelRules[2]!.intent, 'exclude');
    assert.ok(labelRules[2]!.fieldKeywords.includes('价格'));

    // 1c. English directive with `and` / `then` / `but` and lowercase article "a" safety
    const enRules = parseNaturalLanguageMergeDirective(
      "Keep cover.pptx and arrivalTime from A, take a copy of walkingSegment from B, then use theme from C, but drop notes from A",
      selectedNodes,
      availablePaths,
    );
    assert.equal(enRules.length, 4);
    assert.equal(enRules[0]!.targetAlias, 'A');
    assert.equal(enRules[0]!.intent, 'prefer');
    assert.ok(enRules[0]!.fileKeywords.includes('slides/cover.pptx'));
    assert.ok(enRules[0]!.fieldKeywords.includes('arrivalTime'));

    // Critical check: "take a copy of walkingSegment from B" MUST match B, NOT alias A!
    assert.equal(enRules[1]!.targetAlias, 'B');
    assert.equal(enRules[1]!.intent, 'prefer');
    assert.ok(enRules[1]!.fieldKeywords.includes('walkingSegment'));

    assert.equal(enRules[2]!.targetAlias, 'C');
    assert.equal(enRules[2]!.intent, 'prefer');
    assert.ok(enRules[2]!.fieldKeywords.includes('theme'));

    assert.equal(enRules[3]!.targetAlias, 'A');
    assert.equal(enRules[3]!.intent, 'exclude');
    assert.ok(enRules[3]!.fieldKeywords.includes('notes'));

    // 1d. `、` multi-node splitting, `除了` exclusion, freeform note, and empty input
    const extraRules = parseNaturalLanguageMergeDirective(
      '保留 A 的封面、B 的 路线.xlsx；除了 C 的备注不要。整体排版保持商务简洁',
      selectedNodes,
      availablePaths,
    );
    assert.equal(extraRules.length, 4);
    assert.equal(extraRules[0]!.targetAlias, 'A');
    assert.equal(extraRules[1]!.targetAlias, 'B');
    assert.ok(extraRules[1]!.fileKeywords.includes('路线.xlsx'));
    assert.equal(extraRules[2]!.targetAlias, 'C');
    assert.equal(extraRules[2]!.intent, 'exclude');
    assert.equal(extraRules[3]!.intent, 'note');
    assert.equal(extraRules[3]!.targetNodeId, undefined);
    assert.equal(extraRules[3]!.confidence, 'fallback');

    assert.deepEqual(parseNaturalLanguageMergeDirective('   ', selectedNodes, availablePaths), []);
  });

  it('2. executes Layer 1 3-node file assembly with auto DAG LCA, file checkbox toggle, and multi-parent DAG commit', async () => {
    const fx = await createWorkspaceFixture('bp-mmerge-l1-');

    // Base state on main
    writeSyntheticPptx(path.join(fx.workspaceDir, 'slides/cover.pptx'), 'Base Cover', 'v0');
    fs.writeFileSync(path.join(fx.workspaceDir, 'shared.txt'), 'common base\n', 'utf8');
    const base = await fx.sealCheckpoint(MAIN_BRANCH_ID, '基线快照', 1);

    // Branch A (main head): edits cover.pptx + adds plan-a.txt
    writeSyntheticPptx(path.join(fx.workspaceDir, 'slides/cover.pptx'), 'Cover A', 'from A');
    fs.writeFileSync(path.join(fx.workspaceDir, 'docs-a.txt'), 'content from A\n', 'utf8');
    const nodeA = await fx.sealCheckpoint(MAIN_BRANCH_ID, '方案A封面与材料', 2);

    // Branch B: forked from Base -> edits cover.pptx differently + adds docs-b.txt
    const branchBRes = fx.tree.recordExploreSlotBranch({
      baseNodeId: base.nodeId,
      label: '路线方案 B',
      premise: '测试 B 方案文档',
    });
    fs.rmSync(path.join(fx.workspaceDir, 'docs-a.txt'), { force: true });
    writeSyntheticPptx(path.join(fx.workspaceDir, 'slides/cover.pptx'), 'Cover B', 'from B');
    fs.writeFileSync(path.join(fx.workspaceDir, 'docs-b.txt'), 'content from B\n', 'utf8');
    const nodeB = await fx.sealCheckpoint(branchBRes.branch.branchId, '方案B输出', 3);

    // Branch C: forked from Base -> adds docs-c.txt only
    const branchCRes = fx.tree.recordExploreSlotBranch({
      baseNodeId: base.nodeId,
      label: '路线方案 C',
      premise: '补充 C 方案附录',
    });
    fs.rmSync(path.join(fx.workspaceDir, 'docs-b.txt'), { force: true });
    writeSyntheticPptx(path.join(fx.workspaceDir, 'slides/cover.pptx'), 'Base Cover', 'v0');
    fs.writeFileSync(path.join(fx.workspaceDir, 'docs-c.txt'), 'content from C\n', 'utf8');
    const nodeC = await fx.sealCheckpoint(branchCRes.branch.branchId, '方案C附录', 4);

    // Restore live workspace back to main head (nodeA) before merge
    await fx.timeMachine.restoreSnapshot(fx.grant, nodeA.snapshotId, {
      protectedSnapshotIds: fx.tree.getProtectedSnapshotIdsByGrant().get(fx.grant.id) ?? [],
    });

    const orchestrator = new MultiNodeMergeOrchestrator({
      stagingDir: fx.stagingDir,
      processTree: fx.tree,
      timeMachine: fx.timeMachine,
      mountTable: fx.mountTable,
      operationLog: fx.operationLog,
      humanDecisions: fx.decisions,
      resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
    });

    const plan = await orchestrator.planMultiNodeMerge({
      targetGrantId: fx.grant.id,
      targetBranchId: MAIN_BRANCH_ID,
      selectedNodeIds: [nodeA.nodeId, nodeB.nodeId, nodeC.nodeId],
      instruction: '保留 A 的封面',
    });

    // LCA automatically resolved to `base.nodeId`
    assert.equal(plan.baseNodeId, base.nodeId);
    assert.equal(plan.status, 'planned');
    assert.equal(plan.requiresAgentSlot, false);
    assert.equal(plan.layerCounts.fileAssembly, 4);
    assert.equal(plan.layerCounts.conflicts, 0);

    const coverPlan = plan.filePlans.find((f) => f.relativePath === 'slides/cover.pptx');
    assert.ok(coverPlan);
    assert.equal(coverPlan.layer, 'file_assembly');
    assert.equal(coverPlan.action, 'take_from_node');
    assert.equal(coverPlan.chosenNodeId, nodeA.nodeId);
    assert.equal(coverPlan.chosenAlias, 'A');

    // Toggle off `docs-c.txt` via UI checkbox control
    const toggled = orchestrator.toggleFileSelection(plan.mergeId, 'docs-c.txt', false);
    assert.equal(toggled.layerCounts.fileAssembly, 3);
    assert.equal(
      toggled.filePlans.find((f) => f.relativePath === 'docs-c.txt')?.selected,
      false,
    );

    // Commit with explicit human confirmation
    const commitRes = await orchestrator.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
      label: '合入 A+B 精选成果',
    });
    assert.equal(commitRes.status, 'committed');
    assert.equal(commitRes.readbackVerified, true);
    assert.deepEqual(commitRes.mergeParentNodeIds, [nodeA.nodeId, nodeB.nodeId, nodeC.nodeId]);
    assert.ok(commitRes.committedNodeId);
    assert.ok(commitRes.txId);

    // Live workspace has A's cover, docs-a.txt, docs-b.txt, and does NOT have deselected docs-c.txt
    assert.equal(fs.readFileSync(path.join(fx.workspaceDir, 'docs-a.txt'), 'utf8'), 'content from A\n');
    assert.equal(fs.readFileSync(path.join(fx.workspaceDir, 'docs-b.txt'), 'utf8'), 'content from B\n');
    assert.equal(fs.existsSync(path.join(fx.workspaceDir, 'docs-c.txt')), false);

    // ProcessTreeStore has true 3-parent DAG merge node, and original branches remain intact
    const mergeNode = fx.tree.getNode(commitRes.committedNodeId!);
    assert.ok(mergeNode);
    assert.equal(mergeNode.nodeRole, 'merge_commit');
    assert.equal(mergeNode.humanVerified, true);
    assert.deepEqual(mergeNode.mergeParentNodeIds, [nodeA.nodeId, nodeB.nodeId, nodeC.nodeId]);
    assert.equal(fx.tree.getBranch(branchBRes.branch.branchId)?.headNodeId, nodeB.nodeId);
    assert.equal(fx.tree.getBranch(branchCRes.branch.branchId)?.headNodeId, nodeC.nodeId);

    // OperationLog recorded `candidate_publish` and reconciled cleanly
    const opIntent = fx.operationLog.getIntent(commitRes.txId!);
    assert.ok(opIntent);
    assert.equal(opIntent.kind, 'candidate_publish');
    assert.equal(opIntent.status, 'reconciled');
  });

  it('3. executes Layer 2 structured deterministic merge (.xlsx with V1/V2 & row swaps + .json + .md) with conflict holding, decision conflict alerts, and explicit resolution', async () => {
    const fx = await createWorkspaceFixture('bp-mmerge-l2-');

    const baseMd = [
      '# 拜访说明',
      '',
      '## 引言',
      '原始引言内容。',
      '',
      '## 路线安排',
      '原始路线安排。',
      '',
      '## 风险提示',
      '```bash',
      '# code comment must not split heading',
      'echo ok',
      '```',
      '原始风险提示。',
      '',
    ].join('\n');

    const baseJson = JSON.stringify(
      {
        theme: 'light',
        timeoutMs: 3000,
        ui: { fontSize: 14, compact: false },
      },
      null,
      2,
    );

    // Base commit
    writeWorkbookV1(path.join(fx.workspaceDir, 'route.xlsx'), makeBaseRows());
    fs.writeFileSync(path.join(fx.workspaceDir, 'config.json'), baseJson, 'utf8');
    fs.writeFileSync(path.join(fx.workspaceDir, 'README.md'), baseMd, 'utf8');
    const base = await fx.sealCheckpoint(MAIN_BRANCH_ID, '结构化基线', 1);

    // Record an active confirmed human decision that conflicts with A's arrivalTime (09:15 vs 09:30)
    const activeDecision = fx.decisions.recordDecision({
      source: 'human_edit',
      provenance: 'human_verified',
      status: 'confirmed',
      scope: 'this_branch',
      branchId: MAIN_BRANCH_ID,
      objectId: 'V17:company-a',
      targetObject: 'arrivalTime',
      value: '09:15',
      summary: '第一站到达时间确认改为 09:15',
    });

    // Node A: changes arrivalTime=09:30, notes=A备注; config theme=dark & ui.fontSize=16; MD 引言 & 路线安排
    const rowsA = makeBaseRows();
    rowsA[0]!.arrivalTime = '09:30';
    rowsA[0]!.notes = 'A备注';
    writeWorkbookV1(path.join(fx.workspaceDir, 'route.xlsx'), rowsA);
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'config.json'),
      JSON.stringify({ theme: 'dark', timeoutMs: 3000, ui: { fontSize: 16, compact: false } }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'README.md'),
      baseMd
        .replace('原始引言内容。', 'A 更新的精炼引言。')
        .replace('原始路线安排。', 'A 路线安排：先南门后北门。'),
      'utf8',
    );
    const nodeA = await fx.sealCheckpoint(MAIN_BRANCH_ID, '节点A结构化修改', 2);

    // Node B (V2 Chinese template + SWAPPED ROW ORDER!): changes walkingSegment=楼后 3 分钟, notes=B备注; config theme=warm & ui.compact=true; MD 路线安排 & 风险提示
    const branchB = fx.tree.recordExploreSlotBranch({
      baseNodeId: base.nodeId,
      label: '分支 B',
    });
    const rowsB = makeBaseRows().reverse(); // Swapped order: V18 row 2, V17 row 3!
    const v17B = rowsB.find((r) => r.visitId === 'V17')!;
    v17B.walkingSegment = '楼后 3 分钟';
    v17B.notes = 'B备注';
    writeWorkbookV2(path.join(fx.workspaceDir, 'route.xlsx'), rowsB);
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'config.json'),
      JSON.stringify({ theme: 'warm', timeoutMs: 3000, ui: { fontSize: 14, compact: true } }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'README.md'),
      baseMd
        .replace('原始路线安排。', 'B 路线安排：走楼后快捷通道。')
        .replace('原始风险提示。', 'B 补充雨天备选入口。'),
      'utf8',
    );
    const nodeB = await fx.sealCheckpoint(branchB.branch.branchId, '节点B结构化修改', 3);

    // Node C: changes V17.arrivalTime=10:00 (overridden by A), V18.notes=C误改B公司 (excluded by "不要 C 的备注"); config timeoutMs=5000; MD appends ## 预算汇总
    const branchC = fx.tree.recordExploreSlotBranch({
      baseNodeId: base.nodeId,
      label: '分支 C',
    });
    const rowsC = makeBaseRows();
    rowsC[0]!.arrivalTime = '10:00';
    rowsC[1]!.notes = 'C误改B公司';
    writeWorkbookV1(path.join(fx.workspaceDir, 'route.xlsx'), rowsC);
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'config.json'),
      JSON.stringify({ theme: 'light', timeoutMs: 5000, ui: { fontSize: 14, compact: false } }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'README.md'),
      `${baseMd}\n## 预算汇总\nC 补充的预算明细。\n`,
      'utf8',
    );
    const nodeC = await fx.sealCheckpoint(branchC.branch.branchId, '节点C结构化修改', 4);

    // Restore workspace to Base before merging A + B + C
    await fx.timeMachine.restoreSnapshot(fx.grant, base.snapshotId, {
      protectedSnapshotIds: fx.tree.getProtectedSnapshotIdsByGrant().get(fx.grant.id) ?? [],
    });
    const baseRouteDigestBefore = sha256File(path.join(fx.workspaceDir, 'route.xlsx'));

    const orchestrator = new MultiNodeMergeOrchestrator({
      stagingDir: fx.stagingDir,
      processTree: fx.tree,
      timeMachine: fx.timeMachine,
      mountTable: fx.mountTable,
      operationLog: fx.operationLog,
      humanDecisions: fx.decisions,
      resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
    });

    const plan = await orchestrator.planMultiNodeMerge({
      targetGrantId: fx.grant.id,
      targetBranchId: MAIN_BRANCH_ID,
      selectedNodeIds: [nodeA.nodeId, nodeB.nodeId, nodeC.nodeId],
      instruction: '保留 A 的到达时间和 theme 和引言，取 B 的步行段，不要 C 的备注',
    });

    // Must stop in `conflict_hold` because V17.notes (A vs B) and README ## 路线安排 (A vs B) conflict!
    assert.equal(plan.status, 'conflict_hold');
    assert.equal(plan.layerCounts.structuredDeterministic, 3);
    assert.equal(plan.layerCounts.conflicts, 2);

    const xlsxItem = plan.filePlans.find((f) => f.relativePath === 'route.xlsx')!;
    assert.equal(xlsxItem.layer, 'structured_deterministic');
    assert.equal(xlsxItem.action, 'hold_conflict');
    assert.equal(xlsxItem.conflictCount, 1);

    const jsonItem = plan.filePlans.find((f) => f.relativePath === 'config.json')!;
    assert.equal(jsonItem.layer, 'structured_deterministic');
    assert.equal(jsonItem.action, 'structured_merge');
    assert.equal(jsonItem.conflictCount, 0);

    const mdItem = plan.filePlans.find((f) => f.relativePath === 'README.md')!;
    assert.equal(mdItem.layer, 'structured_deterministic');
    assert.equal(mdItem.action, 'hold_conflict');
    assert.equal(mdItem.conflictCount, 1);

    // Active human decision conflict (`09:15` vs `09:30`) MUST be surfaced WITHOUT silent overwrite!
    assert.ok(
      plan.decisionConflicts.some(
        (c) =>
          c.decisionId === activeDecision.decisionId &&
          c.decisionValue === '09:15' &&
          c.incomingValue === '09:30',
      ),
    );

    // Commit MUST be rejected while conflicts are unresolved, leaving live workspace untouched
    const blocked = await orchestrator.commitMultiNodeMerge(plan.mergeId, { humanConfirmed: true });
    assert.equal(blocked.status, 'rejected_unresolved_conflict');
    assert.equal(sha256File(path.join(fx.workspaceDir, 'route.xlsx')), baseRouteDigestBefore);

    // Explicitly resolve both conflicts (A for V17.notes, B for ## 路线安排)
    const afterXlsxResolve = orchestrator.resolveConflictChoice(plan.mergeId, {
      relativePath: 'route.xlsx',
      visitId: 'V17',
      companyId: 'company-a',
      field: 'notes',
      chosenNodeId: 'A',
    });
    assert.equal(afterXlsxResolve.status, 'conflict_hold');
    assert.equal(afterXlsxResolve.layerCounts.conflicts, 1);

    const afterMdResolve = orchestrator.resolveConflictChoice(plan.mergeId, {
      relativePath: 'README.md',
      sectionKey: '## 路线安排',
      chosenNodeId: 'B',
    });
    assert.equal(afterMdResolve.status, 'planned');
    assert.equal(afterMdResolve.layerCounts.conflicts, 0);

    // Commit cleanly
    const committed = await orchestrator.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
    });
    assert.equal(committed.status, 'committed');
    assert.equal(committed.readbackVerified, true);

    // Verify merged route.xlsx cell-by-cell
    const parsedRoute = parseTemplateWorkbook(path.join(fx.workspaceDir, 'route.xlsx'));
    assert.equal(parsedRoute.status, 'ok');
    const v17 = parsedRoute.rows.find((r) => r.visitId === 'V17' && r.companyId === 'company-a')!;
    const v18 = parsedRoute.rows.find((r) => r.visitId === 'V18' && r.companyId === 'company-b')!;
    assert.equal(v17.fields.arrivalTime, '09:30'); // From A (directive; not silently overwritten by 09:15)
    assert.equal(v17.fields.walkingSegment, '楼后 3 分钟'); // From B (survived V2 header + row swap!)
    assert.equal(v17.fields.notes, 'A备注'); // Explicit human conflict choice
    assert.equal(v18.fields.notes, 'B公司原备注'); // C's notes edit excluded -> Base preserved!
    assert.equal(v18.fields.quoteAmount, '88000'); // Untouched field preserved

    // Verify merged config.json has all 4 keys across A, B, C
    const mergedJson = JSON.parse(
      fs.readFileSync(path.join(fx.workspaceDir, 'config.json'), 'utf8'),
    ) as { theme: string; timeoutMs: number; ui: { fontSize: number; compact: boolean } };
    assert.deepEqual(mergedJson, {
      theme: 'dark',
      timeoutMs: 5000,
      ui: { fontSize: 16, compact: true },
    });

    // Verify merged README.md combines A's 引言, B's 路线安排 & 风险提示, C's 预算汇总, and intact fenced code block
    const mergedMd = fs.readFileSync(path.join(fx.workspaceDir, 'README.md'), 'utf8');
    assert.ok(mergedMd.includes('A 更新的精炼引言。'));
    assert.ok(mergedMd.includes('B 路线安排：走楼后快捷通道。'));
    assert.ok(mergedMd.includes('B 补充雨天备选入口。'));
    assert.ok(mergedMd.includes('# code comment must not split heading'));
    assert.ok(mergedMd.includes('## 预算汇总'));
    assert.ok(mergedMd.includes('C 补充的预算明细。'));
  });

  it('4. orchestrates full 3-layer hybrid merge (Layer 1 + Layer 2 + Layer 3 isolated agent merge slot, read-only inputs, host verification, grant/drift guards, and multi-parent DAG commit)', async () => {
    const fx = await createWorkspaceFixture('bp-mmerge-l3-');

    // Reject Library/Caches storage path fail-closed
    assert.throws(
      () =>
        new MultiNodeMergeOrchestrator({
          stagingDir: path.join(os.homedir(), 'Library', 'Caches', 'batonpass-merge-bad'),
        }),
      (err: unknown) => (err as { code?: string })?.code === 'UNSAFE_STORAGE_PATH',
    );

    // Base files
    writeSyntheticPptx(path.join(fx.workspaceDir, 'slides/cover.pptx'), 'Base Cover', 'v0');
    writeSyntheticPptx(path.join(fx.workspaceDir, 'deck/proposal.pptx'), 'Proposal v0', 'Base deck');
    writeWorkbookV1(path.join(fx.workspaceDir, 'route.xlsx'), makeBaseRows());
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'config.json'),
      JSON.stringify({ theme: 'light', retries: 2 }, null, 2),
      'utf8',
    );
    const base = await fx.sealCheckpoint(MAIN_BRANCH_ID, '全链路基线', 1);

    // Confirmed human decision targeting `deck/proposal.pptx` that Harness must preserve!
    const deckDecision = fx.decisions.recordDecision({
      source: 'human_pin',
      provenance: 'human_verified',
      status: 'confirmed',
      scope: 'this_branch',
      branchId: MAIN_BRANCH_ID,
      objectId: 'deck/proposal.pptx',
      targetObject: 'title',
      value: '2026Q4 重点客户拜访方案',
      summary: '方案 PPT 必须保留确认标题 2026Q4 重点客户拜访方案',
    });

    // Node A: edits cover.pptx (Layer 1 via directive), route.xlsx arrivalTime (Layer 2), proposal.pptx (Layer 3)
    writeSyntheticPptx(path.join(fx.workspaceDir, 'slides/cover.pptx'), 'Cover A', 'A brand cover');
    writeSyntheticPptx(path.join(fx.workspaceDir, 'deck/proposal.pptx'), 'Proposal A', 'A financial slides');
    const rowsA = makeBaseRows();
    rowsA[0]!.arrivalTime = '09:30';
    writeWorkbookV1(path.join(fx.workspaceDir, 'route.xlsx'), rowsA);
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'config.json'),
      JSON.stringify({ theme: 'dark', retries: 2 }, null, 2),
      'utf8',
    );
    const nodeA = await fx.sealCheckpoint(MAIN_BRANCH_ID, 'A分支探索', 2, {
      agentId: 'agent-dsh',
      harness: 'dsh',
    });

    // Node B: edits cover.pptx, route.xlsx walkingSegment (Layer 2), proposal.pptx (Layer 3 conflict!)
    const branchB = fx.tree.recordExploreSlotBranch({
      baseNodeId: base.nodeId,
      label: 'Claude 探索分支',
      premise: '优化路线与演示结构',
      assignedHarness: { agentId: 'agent-cc', harness: 'claude-code' },
    });
    writeSyntheticPptx(path.join(fx.workspaceDir, 'slides/cover.pptx'), 'Cover B', 'B cover');
    writeSyntheticPptx(path.join(fx.workspaceDir, 'deck/proposal.pptx'), 'Proposal B', 'B route diagram');
    const rowsB = makeBaseRows();
    rowsB[0]!.walkingSegment = '楼后 3 分钟';
    writeWorkbookV1(path.join(fx.workspaceDir, 'route.xlsx'), rowsB);
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'config.json'),
      JSON.stringify({ theme: 'light', retries: 5 }, null, 2),
      'utf8',
    );
    const nodeB = await fx.sealCheckpoint(branchB.branch.branchId, 'B分支探索', 3, {
      agentId: 'agent-cc',
      harness: 'claude-code',
    });

    // Node C: adds Layer 1 standalone asset `assets/map-c.txt`
    const branchC = fx.tree.recordExploreSlotBranch({
      baseNodeId: base.nodeId,
      label: 'Codex 探索分支',
      premise: '补充步行地图',
    });
    writeSyntheticPptx(path.join(fx.workspaceDir, 'slides/cover.pptx'), 'Base Cover', 'v0');
    writeSyntheticPptx(path.join(fx.workspaceDir, 'deck/proposal.pptx'), 'Proposal v0', 'Base deck');
    writeWorkbookV1(path.join(fx.workspaceDir, 'route.xlsx'), makeBaseRows());
    fs.writeFileSync(
      path.join(fx.workspaceDir, 'config.json'),
      JSON.stringify({ theme: 'light', retries: 2 }, null, 2),
      'utf8',
    );
    fs.mkdirSync(path.join(fx.workspaceDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(fx.workspaceDir, 'assets/map-c.txt'), 'Map from C\n', 'utf8');
    const nodeC = await fx.sealCheckpoint(branchC.branch.branchId, 'C分支地图', 4);

    // Restore workspace to Base so merge commits cleanly onto live Base
    await fx.timeMachine.restoreSnapshot(fx.grant, base.snapshotId, {
      protectedSnapshotIds: fx.tree.getProtectedSnapshotIdsByGrant().get(fx.grant.id) ?? [],
    });
    const baseProposalDigest = sha256File(path.join(fx.workspaceDir, 'deck/proposal.pptx'));

    const orchestrator = new MultiNodeMergeOrchestrator({
      stagingDir: fx.stagingDir,
      processTree: fx.tree,
      timeMachine: fx.timeMachine,
      mountTable: fx.mountTable,
      operationLog: fx.operationLog,
      humanDecisions: fx.decisions,
      resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
    });

    const plan = await orchestrator.planMultiNodeMerge({
      targetGrantId: fx.grant.id,
      targetBranchId: MAIN_BRANCH_ID,
      selectedNodeIds: [nodeA.nodeId, nodeB.nodeId, nodeC.nodeId],
      instruction: '保留 A 的封面和到达时间，取 B 的步行段；把 A 和 B 的 proposal.pptx 融合成新版',
    });

    assert.equal(plan.baseNodeId, base.nodeId);
    assert.equal(plan.requiresAgentSlot, true);
    assert.equal(plan.status, 'awaiting_agent_output');
    assert.equal(plan.layerCounts.fileAssembly, 2); // slides/cover.pptx (A) + assets/map-c.txt (C)
    assert.equal(plan.layerCounts.structuredDeterministic, 2); // route.xlsx + config.json
    assert.equal(plan.layerCounts.agentSemanticSlot, 1); // deck/proposal.pptx

    // Public plan strictly strips `privateStagingDir`
    const publicPlan = orchestrator.getPlan(plan.mergeId);
    assert.ok(publicPlan);
    assert.equal(publicPlan.privateStagingDir, undefined);
    assert.equal(sanitizeMultiNodeMergePlanForPublic(plan).privateStagingDir, undefined);

    // Committing before Layer 3 slot output is verified MUST be rejected
    const earlyCommit = await orchestrator.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
    });
    assert.equal(earlyCommit.status, 'rejected_awaiting_agent_output');

    // Open Layer 3 isolated merge staging slot
    const genBeforeSlot = fx.mountTable.snapshot().mountGeneration;
    const slotView = orchestrator.openAgentMergeSlot(plan.mergeId);
    const snapAfterSlot = fx.mountTable.snapshot();

    assert.equal(slotView.status, 'open');
    assert.ok(slotView.mountName.startsWith('bp-merge-'));
    assert.equal(snapAfterSlot.mountGeneration, genBeforeSlot + 1);
    // DesiredMountTable retains user_share AND registers `merge_slot`
    assert.ok(snapAfterSlot.entries.some((e) => e.kind === 'user_share' && e.grantId === fx.grant.id));
    assert.ok(snapAfterSlot.entries.some((e) => e.kind === 'merge_slot' && e.slotId === slotView.slotId));
    // Public view contains ZERO host paths
    assert.equal(JSON.stringify(slotView).includes(fx.stagingDir), false);
    assert.equal(JSON.stringify(slotView).includes(fx.workspaceDir), false);
    assert.deepEqual(Object.keys(slotView.readOnlyInputPaths).sort(), ['A', 'B', 'C', 'base']);
    assert.deepEqual(slotView.expectedRelativeFiles, ['deck/proposal.pptx']);
    assert.ok(slotView.mandatoryConstraints.some((c) => c.includes(deckDecision.decisionId)));

    const hostPaths = orchestrator.getAgentMergeSlotHostPaths(plan.mergeId)!;
    assert.ok(hostPaths);
    assert.ok(fs.existsSync(hostPaths.briefFilePath));
    assert.ok(fs.readFileSync(hostPaths.briefFilePath, 'utf8').includes('2026Q4 重点客户拜访方案'));

    // Verify OS-enforced READ-ONLY protection on `inputs/` (attempting write fails with EACCES!)
    assert.throws(
      () => fs.writeFileSync(path.join(hostPaths.inputDirsByAlias.A!, 'tamper.txt'), 'nope'),
      (err: NodeJS.ErrnoException) => err.code === 'EACCES' || err.code === 'EPERM',
    );

    // Simulate Harness writing symlink inside `output/` -> Host verifier MUST fail-closed!
    const evilLink = path.join(hostPaths.outputDir, 'escape-link');
    fs.symlinkSync('/etc/hosts', evilLink);
    assert.throws(
      () => orchestrator.verifyAgentMergeOutput(plan.mergeId),
      (err: unknown) => err instanceof MultiNodeMergeError && err.code === 'SECURITY_VIOLATION',
    );
    fs.unlinkSync(evilLink);

    // Harness writes merged `deck/proposal.pptx` into `output/` WITHOUT the mandatory title -> triggers decision conflict alert!
    writeSyntheticPptx(
      path.join(hostPaths.outputDir, 'deck/proposal.pptx'),
      'Draft Title Missing Decision',
      'Merged A financials + B route diagram',
    );
    const submitted = orchestrator.submitAgentMergeOutput(plan.mergeId, {
      agent: { agentId: 'agent-cc', harness: 'claude-code', model: 'sonnet' },
      summary: '融合了 A 财务页与 B 路线图',
    });
    assert.equal(submitted.status, 'agent_submitted');
    // Live workspace MUST STILL BE 100% UNTOUCHED after Harness submission!
    assert.equal(sha256File(path.join(fx.workspaceDir, 'deck/proposal.pptx')), baseProposalDigest);

    // Host independent verification detects the decision conflict without modifying output/
    const verify1 = orchestrator.verifyAgentMergeOutput(plan.mergeId);
    assert.equal(verify1.readyForHumanConfirm, true);
    assert.equal(verify1.plan.status, 'agent_submitted_ready');
    assert.equal(verify1.slot.status, 'verified_ready');
    assert.deepEqual(verify1.diffAgainstTarget.modified, ['deck/proposal.pptx']);
    assert.ok(verify1.decisionConflicts.some((c) => c.decisionId === deckDecision.decisionId));
    assert.ok(verify1.verificationSummary.includes('宿主机独立核验完成'));
    // Live workspace STILL 100% UNTOUCHED after verification!
    assert.equal(sha256File(path.join(fx.workspaceDir, 'deck/proposal.pptx')), baseProposalDigest);

    // Harness updates output/ to preserve the confirmed title & re-verifies cleanly
    writeSyntheticPptx(
      path.join(hostPaths.outputDir, 'deck/proposal.pptx'),
      '2026Q4 重点客户拜访方案',
      'Merged A financials + B route diagram',
    );
    orchestrator.submitAgentMergeOutput(plan.mergeId, {
      agent: { agentId: 'agent-cc', harness: 'claude-code' },
      summary: '补回人类确认标题并完成最终语义合入',
    });
    const verify2 = orchestrator.verifyAgentMergeOutput(plan.mergeId);
    assert.equal(verify2.plan.status, 'agent_submitted_ready');
    assert.equal(verify2.decisionConflicts.length, 0);

    // Guard check A: humanConfirmed=false MUST be rejected
    const unconfirmed = await orchestrator.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: false,
    });
    assert.equal(unconfirmed.status, 'rejected_not_confirmed');
    assert.equal(sha256File(path.join(fx.workspaceDir, 'deck/proposal.pptx')), baseProposalDigest);

    // Guard check B: revoked grant right before publish MUST reject and cancel operation log intent
    let grantValid = true;
    const revokedRes = await orchestrator.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
      verifyGrantValid: () => (grantValid ? { valid: true } : { valid: false, reason: 'revoked mid-commit' }),
      beforePrePublishRecheck: () => {
        grantValid = false;
      },
    });
    assert.equal(revokedRes.status, 'rejected_grant_invalid');
    assert.equal(fx.operationLog.getIntent(revokedRes.txId!)?.status, 'cancelled');
    assert.equal(sha256File(path.join(fx.workspaceDir, 'deck/proposal.pptx')), baseProposalDigest);

    // Guard check C: concurrent edit drift right before publish MUST reject without overwriting live file
    const liveConfigPath = path.join(fx.workspaceDir, 'config.json');
    const savedConfigText = fs.readFileSync(liveConfigPath, 'utf8');
    const driftRes = await orchestrator.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
      beforePrePublishRecheck: () => {
        fs.writeFileSync(liveConfigPath, '{"theme":"human-concurrent-edit"}', 'utf8');
      },
    });
    assert.equal(driftRes.status, 'rejected_stale_target');
    assert.equal(fs.readFileSync(liveConfigPath, 'utf8'), '{"theme":"human-concurrent-edit"}');
    // Restore config.json back to plan baseline for the real commit
    fs.writeFileSync(liveConfigPath, savedConfigText, 'utf8');

    // Final atomic human-confirmed commit!
    const committed = await orchestrator.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
      label: '三层自然语言融合提交',
    });
    assert.equal(committed.status, 'committed');
    assert.equal(committed.readbackVerified, true);
    assert.ok(committed.committedNodeId);
    assert.deepEqual(committed.mergeParentNodeIds, [nodeA.nodeId, nodeB.nodeId, nodeC.nodeId]);
    assert.equal(committed.appliedFiles.length, 5);

    // Verify all 3 layers landed atomically on disk
    assert.equal(fs.readFileSync(path.join(fx.workspaceDir, 'assets/map-c.txt'), 'utf8'), 'Map from C\n');
    const mergedRoute = parseTemplateWorkbook(path.join(fx.workspaceDir, 'route.xlsx'));
    assert.equal(mergedRoute.status, 'ok');
    assert.equal(mergedRoute.rows[0]!.fields.arrivalTime, '09:30');
    assert.equal(mergedRoute.rows[0]!.fields.walkingSegment, '楼后 3 分钟');
    assert.deepEqual(JSON.parse(fs.readFileSync(liveConfigPath, 'utf8')), {
      theme: 'dark',
      retries: 5,
    });
    assert.equal(
      sha256File(path.join(fx.workspaceDir, 'deck/proposal.pptx')) !== baseProposalDigest,
      true,
    );

    // Verify Layer 3 merge slot was unregistered & permanently retired in DesiredMountTable
    assert.equal(fx.mountTable.getEntryBySlotId(slotView.slotId), null);
    assert.equal(fx.mountTable.isMountNameRetired(slotView.mountName), true);
    assert.equal(fs.existsSync(hostPaths.slotRootDir), false);

    // Verify true 3-parent DAG node in ProcessTreeStore and all original branches untouched
    const dagNode = fx.tree.getNode(committed.committedNodeId!)!;
    assert.equal(dagNode.nodeRole, 'merge_commit');
    assert.equal(dagNode.humanVerified, true);
    assert.deepEqual(dagNode.mergeParentNodeIds, [nodeA.nodeId, nodeB.nodeId, nodeC.nodeId]);
    assert.equal(fx.tree.getBranch(branchB.branch.branchId)?.headNodeId, nodeB.nodeId);
    assert.equal(fx.tree.getBranch(branchC.branch.branchId)?.headNodeId, nodeC.nodeId);

    // Verify idempotent replay returns `alreadyApplied: true` without creating duplicate nodes
    const nodeCountBeforeReplay = fx.tree.listNodes().length;
    const replayed = await orchestrator.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
    });
    assert.equal(replayed.status, 'committed');
    assert.equal(replayed.alreadyApplied, true);
    assert.equal(fx.tree.listNodes().length, nodeCountBeforeReplay);
  });

  it('5. fails closed on hazardous formula .xlsx (escalates to Layer 3) and cleans/retires slot on cancelMerge', async () => {
    const fx = await createWorkspaceFixture('bp-mmerge-cancel-');

    writeWorkbookV1(path.join(fx.workspaceDir, 'route.xlsx'), makeBaseRows());
    const base = await fx.sealCheckpoint(MAIN_BRANCH_ID, '基线', 1);

    // Node A puts a formula into route.xlsx
    writeFormulaXlsx(path.join(fx.workspaceDir, 'route.xlsx'));
    const nodeA = await fx.sealCheckpoint(MAIN_BRANCH_ID, '含公式节点A', 2);

    // Node B edits route.xlsx normally
    const branchB = fx.tree.recordExploreSlotBranch({ baseNodeId: base.nodeId, label: '分支B' });
    const rowsB = makeBaseRows();
    rowsB[0]!.walkingSegment = '西门 4 分钟';
    writeWorkbookV1(path.join(fx.workspaceDir, 'route.xlsx'), rowsB);
    const nodeB = await fx.sealCheckpoint(branchB.branch.branchId, '正常节点B', 3);

    await fx.timeMachine.restoreSnapshot(fx.grant, base.snapshotId, {
      protectedSnapshotIds: fx.tree.getProtectedSnapshotIdsByGrant().get(fx.grant.id) ?? [],
    });

    const orchestrator = new MultiNodeMergeOrchestrator({
      stagingDir: fx.stagingDir,
      processTree: fx.tree,
      timeMachine: fx.timeMachine,
      mountTable: fx.mountTable,
      operationLog: fx.operationLog,
      resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
    });

    const plan = await orchestrator.planMultiNodeMerge({
      targetGrantId: fx.grant.id,
      targetBranchId: MAIN_BRANCH_ID,
      selectedNodeIds: [nodeA.nodeId, nodeB.nodeId],
      instruction: '',
    });

    const routeItem = plan.filePlans.find((f) => f.relativePath === 'route.xlsx')!;
    assert.equal(routeItem.layer, 'agent_semantic_slot');
    assert.equal(plan.requiresAgentSlot, true);
    assert.ok(routeItem.reason.includes('formula_detected'));

    const slot = orchestrator.openAgentMergeSlot(plan.mergeId);
    const hostPaths = orchestrator.getAgentMergeSlotHostPaths(plan.mergeId)!;
    assert.ok(fs.existsSync(hostPaths.slotRootDir));

    const cancelled = orchestrator.cancelMerge(plan.mergeId, '用户决定放弃本次合并');
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.agentMergeSlot?.status, 'cancelled');
    assert.equal(fx.mountTable.getEntryBySlotId(slot.slotId), null);
    assert.equal(fx.mountTable.isMountNameRetired(slot.mountName), true);
    assert.equal(fs.existsSync(hostPaths.slotRootDir), false);

    const afterCancel = await orchestrator.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
    });
    assert.equal(afterCancel.status, 'rejected_cancelled');
  });

  it('6. recovers cleanly across crash stages (after_intent_saved & after_publish_before_tree) with double-restart idempotency', async () => {
    const fx = await createWorkspaceFixture('bp-mmerge-crash-');

    fs.writeFileSync(path.join(fx.workspaceDir, 'notes.md'), '# 标题\n\n## 第一节\nBase 1\n\n## 第二节\nBase 2\n', 'utf8');
    const base = await fx.sealCheckpoint(MAIN_BRANCH_ID, '崩溃测试基线', 1);

    fs.writeFileSync(path.join(fx.workspaceDir, 'notes.md'), '# 标题\n\n## 第一节\nA 1\n\n## 第二节\nBase 2\n', 'utf8');
    const nodeA = await fx.sealCheckpoint(MAIN_BRANCH_ID, 'A修改第一节', 2);

    const branchB = fx.tree.recordExploreSlotBranch({ baseNodeId: base.nodeId, label: 'B分支' });
    fs.writeFileSync(path.join(fx.workspaceDir, 'notes.md'), '# 标题\n\n## 第一节\nBase 1\n\n## 第二节\nB 2\n', 'utf8');
    const nodeB = await fx.sealCheckpoint(branchB.branch.branchId, 'B修改第二节', 3);

    await fx.timeMachine.restoreSnapshot(fx.grant, base.snapshotId, {
      protectedSnapshotIds: fx.tree.getProtectedSnapshotIdsByGrant().get(fx.grant.id) ?? [],
    });

    const orchestrator = new MultiNodeMergeOrchestrator({
      stagingDir: fx.stagingDir,
      processTree: fx.tree,
      timeMachine: fx.timeMachine,
      mountTable: fx.mountTable,
      operationLog: fx.operationLog,
      humanDecisions: fx.decisions,
      resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
    });

    const plan1 = await orchestrator.planMultiNodeMerge({
      mergeId: 'crash_intent_case',
      targetGrantId: fx.grant.id,
      targetBranchId: MAIN_BRANCH_ID,
      selectedNodeIds: [nodeA.nodeId, nodeB.nodeId],
      instruction: '',
    });

    // Crash A: right after intent saved (before any write)
    await assert.rejects(
      () =>
        orchestrator.commitMultiNodeMerge(plan1.mergeId, {
          humanConfirmed: true,
          crashHook: (stage) => {
            if (stage === 'after_intent_saved') throw new Error('SIMULATED_CRASH_AFTER_INTENT');
          },
        }),
      /SIMULATED_CRASH_AFTER_INTENT/,
    );

    const logRestart1 = new DurableOperationLog({ logDir: fx.logDir });
    const verifier = createMultiNodeMergeStartupVerifier({
      processTree: fx.tree,
      timeMachine: fx.timeMachine,
      humanDecisions: fx.decisions,
      mountTable: fx.mountTable,
      resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
    });
    const report1 = await logRestart1.reconcileOnStartup(verifier);
    assert.equal(report1.entries.length, 1);
    assert.equal(report1.entries[0]!.outcome, 'cancelled_not_executed');

    // Crash B: right after publish, BEFORE recording DAG merge node & decision
    const plan2 = await orchestrator.planMultiNodeMerge({
      mergeId: 'crash_publish_case',
      targetGrantId: fx.grant.id,
      targetBranchId: MAIN_BRANCH_ID,
      selectedNodeIds: [nodeA.nodeId, nodeB.nodeId],
      instruction: '',
    });
    const nodesBeforeCrash = fx.tree.listNodes().length;
    const decisionsBeforeCrash = fx.decisions.listDecisions().length;

    await assert.rejects(
      () =>
        orchestrator.commitMultiNodeMerge(plan2.mergeId, {
          humanConfirmed: true,
          operationLog: logRestart1,
          crashHook: (stage) => {
            if (stage === 'after_publish_before_tree') {
              throw new Error('SIMULATED_CRASH_AFTER_PUBLISH');
            }
          },
        }),
      /SIMULATED_CRASH_AFTER_PUBLISH/,
    );

    // Live file was atomically written, but DAG node & decision have NOT been backfilled yet
    const diskMd = fs.readFileSync(path.join(fx.workspaceDir, 'notes.md'), 'utf8');
    assert.ok(diskMd.includes('A 1') && diskMd.includes('B 2'));
    assert.equal(fx.tree.listNodes().length, nodesBeforeCrash);
    assert.equal(fx.decisions.listDecisions().length, decisionsBeforeCrash);

    // Restart #1: reconciles and backfills DAG merge node + human decision (first intent already settled)
    const logRestart2 = new DurableOperationLog({ logDir: fx.logDir });
    const report2 = await logRestart2.reconcileOnStartup(verifier);
    assert.deepEqual(
      report2.entries.map((e) => e.outcome),
      ['already_settled', 'reconciled_backfilled'],
    );
    assert.equal(fx.tree.listNodes().length, nodesBeforeCrash + 1);
    assert.equal(fx.decisions.listDecisions().length, decisionsBeforeCrash + 1);

    const backfilledMergeNode = fx.tree.listNodes().at(-1)!;
    assert.equal(backfilledMergeNode.nodeRole, 'merge_commit');
    assert.deepEqual(backfilledMergeNode.mergeParentNodeIds, [nodeA.nodeId, nodeB.nodeId]);

    // Restart #2 (double-restart idempotency): all already_settled, zero duplicate DAG nodes or decisions
    const logRestart3 = new DurableOperationLog({ logDir: fx.logDir });
    const report3 = await logRestart3.reconcileOnStartup(verifier);
    assert.deepEqual(
      report3.entries.map((e) => e.outcome),
      ['already_settled', 'already_settled'],
    );
    assert.equal(fx.tree.listNodes().length, nodesBeforeCrash + 1);
    assert.equal(fx.decisions.listDecisions().length, decisionsBeforeCrash + 1);
  });

  it('7. Stage 7.3 P0-1: freezes unmounted immutable Layer 3 candidate (defeats late-save & output deletion), enforces single-use approvalToken, and invalidates on selection/conflict edits', async () => {
    const root = makeTempDir('bp-mmerge-p0-1-');
    const baseDir = path.join(root, 'base');
    const dirA = path.join(root, 'A');
    const dirB = path.join(root, 'B');
    const targetDir = path.join(root, 'target');
    const stagingDir = path.join(root, 'staging');
    const logDir = path.join(root, 'oplog');
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });

    // Binary/complex file modified by both A & B (Layer 3) + Layer 1 file modified only by A
    fs.writeFileSync(path.join(baseDir, 'deck.bin'), Buffer.from('base-binary'));
    fs.writeFileSync(path.join(dirA, 'deck.bin'), Buffer.from('A-binary'));
    fs.writeFileSync(path.join(dirA, 'extra-a.txt'), 'extra from A\n', 'utf8');
    fs.writeFileSync(path.join(dirB, 'deck.bin'), Buffer.from('B-binary'));
    fs.writeFileSync(path.join(targetDir, 'deck.bin'), Buffer.from('base-binary'));

    const operationLog = new DurableOperationLog({ logDir });
    const mountTable = new DesiredMountTable({
      homeDir: root,
      statePath: path.join(root, 'mount-table.json'),
    });
    const orch = new MultiNodeMergeOrchestrator({
      stagingDir,
      mountTable,
      operationLog,
    });

    const plan = await orch.planMultiNodeMerge({
      mergeId: 'stage73_late_save',
      targetGrantId: 'grant_p01',
      targetMountName: 'work',
      targetHostPath: targetDir,
      selectedNodeIds: ['node_A', 'node_B'],
      snapshotDirOverrides: { base: baseDir, node_A: dirA, node_B: dirB },
      instruction: '合并 deck.bin 与 extra-a.txt',
    });
    assert.equal(plan.planRevision, 1);
    assert.equal(plan.requiresAgentSlot, true);

    const slot = orch.openAgentMergeSlot(plan.mergeId);
    const hostPaths = orch.getAgentMergeSlotHostPaths(plan.mergeId)!;

    // Harness writes reviewed bytes into output/
    fs.writeFileSync(path.join(hostPaths.outputDir, 'deck.bin'), Buffer.from('reviewed-v1'));
    orch.submitAgentMergeOutput(plan.mergeId, { summary: 'reviewed v1 ready' });
    const verified = orch.verifyAgentMergeOutput(plan.mergeId);
    assert.equal(verified.readyForHumanConfirm, true);
    assert.equal(verified.slot.status, 'verified_ready');
    assert.equal(verified.slot.totalVerifiedDiffCount, 1);
    assert.equal(verified.slot.noEffectiveChanges, false);
    assert.ok(verified.slot.approvalToken);
    assert.equal(verified.plan.approvalToken, verified.slot.approvalToken);
    assert.ok(verified.slot.frozenCandidateDigest);
    assert.ok((verified.plan.planRevision ?? 0) > (plan.planRevision ?? 0));

    // Frozen immutable candidate dir MUST live outside mounted `slot/` with 0o500/0o400 permissions
    const verifiedCandidatesRoot = path.join(stagingDir, plan.mergeId, 'verified-candidates');
    const frozenCandidateDir = path.join(verifiedCandidatesRoot, verified.slot.approvalToken!);
    assert.ok(fs.existsSync(path.join(frozenCandidateDir, 'files', 'deck.bin')));
    assert.equal(frozenCandidateDir.startsWith(hostPaths.slotRootDir), false);
    if (typeof process.getuid === 'function') {
      assert.equal(fs.lstatSync(frozenCandidateDir).mode & 0o777, 0o500);
      assert.equal(fs.lstatSync(path.join(frozenCandidateDir, 'files', 'deck.bin')).mode & 0o777, 0o400);
    }

    // Strictly ZERO host paths in sanitized public view
    const publicJson = JSON.stringify(sanitizeMultiNodeMergePlanForPublic(verified.plan));
    assert.equal(publicJson.includes(stagingDir), false);
    assert.equal(publicJson.includes(targetDir), false);
    assert.equal(publicJson.includes('verified-candidates'), false);

    // Toggling a Layer 1 file bumps planRevision and invalidates old approvalToken!
    const oldToken = verified.slot.approvalToken!;
    const revBeforeToggle = verified.plan.planRevision!;
    const toggled = orch.toggleFileSelection(plan.mergeId, 'extra-a.txt', false);
    assert.ok((toggled.planRevision ?? 0) > revBeforeToggle);
    assert.notEqual(toggled.approvalToken, oldToken);
    assert.ok(toggled.approvalToken);

    // Passing stale oldToken MUST be rejected with rejected_approval_stale
    const staleReject = await orch.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
      approvalToken: oldToken,
    });
    assert.equal(staleReject.status, 'rejected_approval_stale');
    assert.equal(fs.readFileSync(path.join(targetDir, 'deck.bin'), 'utf8'), 'base-binary');

    // Re-enable extra-a.txt and also verify resolveConflictChoice bumps planRevision & invalidates previous token
    const reEnabled = orch.toggleFileSelection(plan.mergeId, 'extra-a.txt', true);
    const tokenBeforeResolve = reEnabled.approvalToken!;
    assert.notEqual(tokenBeforeResolve, oldToken);
    const revBeforeResolve = reEnabled.planRevision!;
    const resolvedChoice = orch.resolveConflictChoice(plan.mergeId, {
      relativePath: 'extra-a.txt',
      chosenNodeId: 'A',
    });
    assert.ok((resolvedChoice.planRevision ?? 0) > revBeforeResolve);
    assert.notEqual(resolvedChoice.approvalToken, tokenBeforeResolve);
    const staleAfterResolve = await orch.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
      approvalToken: tokenBeforeResolve,
    });
    assert.equal(staleAfterResolve.status, 'rejected_approval_stale');
    const activeToken = resolvedChoice.approvalToken!;
    assert.notEqual(activeToken, oldToken);

    // P0-1 late-save attack: Harness overwrites writable `output/deck.bin` AFTER verify (and even deletes it)!
    fs.writeFileSync(path.join(hostPaths.outputDir, 'deck.bin'), Buffer.from('late-save-poison'));
    const commitRes = await orch.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
      approvalToken: activeToken,
    });
    assert.equal(commitRes.status, 'committed');
    assert.equal(commitRes.readbackVerified, true);
    // Live target MUST receive the reviewed frozen bytes, NEVER the late save!
    assert.equal(fs.readFileSync(path.join(targetDir, 'deck.bin'), 'utf8'), 'reviewed-v1');
    assert.equal(fs.readFileSync(path.join(targetDir, 'extra-a.txt'), 'utf8'), 'extra from A\n');
    // Verified candidates dir cleaned up after commit and approvalToken consumed
    assert.equal(fs.existsSync(verifiedCandidatesRoot), false);
    assert.equal(commitRes.plan.approvalToken, undefined);

    // Sub-case B: Missing output/ file MUST fail verify (never silently turn into deletion),
    // and tampering with frozen candidate dir MUST fail closed with rejected_approval_stale!
    const targetDir2 = path.join(root, 'target2');
    fs.mkdirSync(targetDir2, { recursive: true });
    fs.writeFileSync(path.join(targetDir2, 'deck.bin'), Buffer.from('base-binary'));
    const plan2 = await orch.planMultiNodeMerge({
      mergeId: 'stage73_tamper_test',
      targetGrantId: 'grant_p01_2',
      targetMountName: 'work2',
      targetHostPath: targetDir2,
      selectedNodeIds: ['node_A', 'node_B'],
      snapshotDirOverrides: { base: baseDir, node_A: dirA, node_B: dirB },
      instruction: '合并 deck.bin',
    });
    orch.openAgentMergeSlot(plan2.mergeId);
    const hp2 = orch.getAgentMergeSlotHostPaths(plan2.mergeId)!;

    // Delete expected file in output/ -> verifyAgentMergeOutput MUST refuse!
    fs.unlinkSync(path.join(hp2.outputDir, 'deck.bin'));
    const verifyMissing = orch.verifyAgentMergeOutput(plan2.mergeId);
    assert.equal(verifyMissing.readyForHumanConfirm, false);
    assert.notEqual(verifyMissing.slot.status, 'verified_ready');
    assert.equal(verifyMissing.slot.approvalToken, undefined);
    const commitMissing = await orch.commitMultiNodeMerge(plan2.mergeId, { humanConfirmed: true });
    assert.equal(commitMissing.status, 'rejected_awaiting_agent_output');
    assert.equal(fs.existsSync(path.join(targetDir2, 'deck.bin')), true);

    // Now write reviewed bytes, verify, then tamper frozen candidate on disk -> rejected_approval_stale!
    fs.writeFileSync(path.join(hp2.outputDir, 'deck.bin'), Buffer.from('reviewed-v2'));
    const verifyOk = orch.verifyAgentMergeOutput(plan2.mergeId);
    assert.equal(verifyOk.readyForHumanConfirm, true);
    const frozenFile2 = path.join(
      stagingDir,
      plan2.mergeId,
      'verified-candidates',
      verifyOk.slot.approvalToken!,
      'files',
      'deck.bin',
    );
    makeWritableRecursive(path.dirname(frozenFile2));
    fs.writeFileSync(frozenFile2, Buffer.from('tampered-on-disk'));
    const tamperRes = await orch.commitMultiNodeMerge(plan2.mergeId, {
      humanConfirmed: true,
      approvalToken: verifyOk.slot.approvalToken,
    });
    assert.equal(tamperRes.status, 'rejected_approval_stale');
    assert.ok((tamperRes.plan.staleReasons?.length ?? 0) > 0);
    assert.equal(fs.readFileSync(path.join(targetDir2, 'deck.bin'), 'utf8'), 'base-binary');
  });

  it('8. Stage 7.3 P1-1: blocks zero-change Layer 3 output (noEffectiveChanges) and blocks commit when non-written workspace context file (theme.json) drifts', async () => {
    const root = makeTempDir('bp-mmerge-p1-1-');
    const baseDir = path.join(root, 'base');
    const dirA = path.join(root, 'A');
    const dirB = path.join(root, 'B');
    const targetDir = path.join(root, 'target');
    const stagingDir = path.join(root, 'staging');
    const logDir = path.join(root, 'oplog');
    for (const d of [baseDir, dirA, dirB, targetDir]) fs.mkdirSync(d, { recursive: true });

    // `theme.json` is an unchanged companion context file (NOT in write set); `deck.bin` is Layer 3
    for (const d of [baseDir, dirA, dirB, targetDir]) {
      fs.writeFileSync(path.join(d, 'theme.json'), '{"color":"blue"}\n', 'utf8');
    }
    fs.writeFileSync(path.join(baseDir, 'deck.bin'), Buffer.from('base'));
    fs.writeFileSync(path.join(dirA, 'deck.bin'), Buffer.from('A-edit'));
    fs.writeFileSync(path.join(dirB, 'deck.bin'), Buffer.from('B-edit'));
    fs.writeFileSync(path.join(targetDir, 'deck.bin'), Buffer.from('base'));

    const operationLog = new DurableOperationLog({ logDir });
    const orch = new MultiNodeMergeOrchestrator({ stagingDir, operationLog });

    const plan = await orch.planMultiNodeMerge({
      mergeId: 'stage73_noop_and_context',
      targetGrantId: 'grant_p11',
      targetMountName: 'work',
      targetHostPath: targetDir,
      selectedNodeIds: ['A', 'B'],
      snapshotDirOverrides: { base: baseDir, A: dirA, B: dirB },
      instruction: '合并 deck.bin',
    });
    orch.openAgentMergeSlot(plan.mergeId);
    const hp = orch.getAgentMergeSlotHostPaths(plan.mergeId)!;

    // 1. `unchanged` repro: submit without editing output/ -> readyForHumanConfirm MUST be false!
    orch.submitAgentMergeOutput(plan.mergeId, { summary: 'no changes made' });
    const verifyNoOp = orch.verifyAgentMergeOutput(plan.mergeId);
    assert.equal(verifyNoOp.readyForHumanConfirm, false);
    assert.equal(verifyNoOp.slot.totalVerifiedDiffCount, 0);
    assert.equal(verifyNoOp.slot.noEffectiveChanges, true);
    assert.notEqual(verifyNoOp.slot.status, 'verified_ready');
    assert.equal(verifyNoOp.slot.approvalToken, undefined);
    assert.ok((verifyNoOp.plan.staleReasons?.length ?? 0) > 0);
    const commitNoOpBlocked = await orch.commitMultiNodeMerge(plan.mergeId, { humanConfirmed: true });
    assert.equal(commitNoOpBlocked.status, 'rejected_awaiting_agent_output');

    // 2. `context-change` repro: edit deck.bin, verify (captures theme.json digest), then edit theme.json!
    fs.writeFileSync(path.join(hp.outputDir, 'deck.bin'), Buffer.from('merged-for-blue-theme'));
    orch.submitAgentMergeOutput(plan.mergeId, { summary: 'merged for blue theme' });
    const verify1 = orch.verifyAgentMergeOutput(plan.mergeId);
    assert.equal(verify1.readyForHumanConfirm, true);
    assert.equal(verify1.slot.noEffectiveChanges, false);
    assert.equal(verify1.slot.totalVerifiedDiffCount, 1);
    assert.ok(verify1.slot.verifiedDependencyDigests?.['theme.json']);

    // User modifies non-written companion file `theme.json` AFTER verification!
    fs.writeFileSync(path.join(targetDir, 'theme.json'), '{"color":"green"}\n', 'utf8');
    const driftReject = await orch.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
      approvalToken: verify1.slot.approvalToken,
    });
    assert.equal(driftReject.status, 'rejected_dependency_drifted');
    assert.ok(driftReject.plan.staleReasons?.some((r) => r.includes('theme.json')));
    assert.equal(driftReject.plan.approvalToken, undefined);
    assert.equal(fs.readFileSync(path.join(targetDir, 'deck.bin'), 'utf8'), 'base');

    // Re-verifying acknowledges new theme.json digest & mints fresh token -> commit succeeds!
    const verify2 = orch.verifyAgentMergeOutput(plan.mergeId);
    assert.equal(verify2.readyForHumanConfirm, true);
    assert.notEqual(
      verify2.slot.verifiedDependencyDigests?.['theme.json'],
      verify1.slot.verifiedDependencyDigests?.['theme.json'],
    );
    const committed = await orch.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
      approvalToken: verify2.slot.approvalToken,
    });
    assert.equal(committed.status, 'committed');
    assert.equal(fs.readFileSync(path.join(targetDir, 'deck.bin'), 'utf8'), 'merged-for-blue-theme');
  });

  it('9. Stage 7.3 P0-2: retracted human decisions never resurrect in openAgentMergeSlot/MERGE_BRIEF and post-verify retraction invalidates approval', async () => {
    const root = makeTempDir('bp-mmerge-p0-2-');
    const baseDir = path.join(root, 'base');
    const dirA = path.join(root, 'A');
    const dirB = path.join(root, 'B');
    const targetDir = path.join(root, 'target');
    const stagingDir = path.join(root, 'staging');
    const logDir = path.join(root, 'oplog');
    for (const d of [baseDir, dirA, dirB, targetDir]) fs.mkdirSync(d, { recursive: true });

    fs.writeFileSync(path.join(baseDir, 'deck.bin'), Buffer.from('base'));
    fs.writeFileSync(path.join(dirA, 'deck.bin'), Buffer.from('A'));
    fs.writeFileSync(path.join(dirB, 'deck.bin'), Buffer.from('B'));
    fs.writeFileSync(path.join(targetDir, 'deck.bin'), Buffer.from('base'));

    const decisions = new HumanDecisionStore({
      storePath: path.join(root, 'human-decisions.json'),
    });
    const operationLog = new DurableOperationLog({ logDir });
    const orch = new MultiNodeMergeOrchestrator({
      stagingDir,
      humanDecisions: decisions,
      operationLog,
    });

    // Record dec1 BEFORE planMultiNodeMerge, then retract BEFORE openAgentMergeSlot (Codex §2 decision repro)
    decisions.recordDecision({
      decisionId: 'dec_retract_before_slot',
      branchId: MAIN_BRANCH_ID,
      source: 'human_edit',
      provenance: 'human_verified',
      status: 'confirmed',
      scope: 'this_branch',
      summary: 'Use blue theme',
    });

    const plan = await orch.planMultiNodeMerge({
      mergeId: 'stage73_decision_retract',
      targetGrantId: 'grant_p02',
      targetMountName: 'work',
      targetBranchId: MAIN_BRANCH_ID,
      targetHostPath: targetDir,
      selectedNodeIds: ['A', 'B'],
      snapshotDirOverrides: { base: baseDir, A: dirA, B: dirB },
      instruction: '合并 deck.bin',
    });

    decisions.retractDecision('dec_retract_before_slot', 'user changed mind');

    const slot = orch.openAgentMergeSlot(plan.mergeId);
    assert.deepEqual(slot.mandatoryConstraints, []);
    const hp = orch.getAgentMergeSlotHostPaths(plan.mergeId)!;
    const briefContent = fs.readFileSync(hp.briefFilePath, 'utf8');
    assert.equal(briefContent.includes('dec_retract_before_slot'), false);
    assert.equal(briefContent.includes('Use blue theme'), false);

    // Record dec2, verify output (captures dec2 in verifiedActiveDecisionIds), then retract dec2 BEFORE commit!
    decisions.recordDecision({
      decisionId: 'dec_retract_after_verify',
      branchId: MAIN_BRANCH_ID,
      source: 'human_edit',
      provenance: 'human_verified',
      status: 'confirmed',
      scope: 'this_branch',
      summary: 'Keep executive summary concise',
    });
    fs.writeFileSync(path.join(hp.outputDir, 'deck.bin'), Buffer.from('merged-with-dec2'));
    orch.submitAgentMergeOutput(plan.mergeId, { summary: 'merged honoring dec2' });
    const verified = orch.verifyAgentMergeOutput(plan.mergeId);
    assert.equal(verified.readyForHumanConfirm, true);
    assert.deepEqual(verified.slot.verifiedActiveDecisionIds, ['dec_retract_after_verify']);

    decisions.retractDecision('dec_retract_after_verify', 'no longer needed');

    const staleCommit = await orch.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
      approvalToken: verified.slot.approvalToken,
    });
    assert.equal(staleCommit.status, 'rejected_approval_stale');
    assert.ok(staleCommit.plan.staleReasons?.some((r) => r.includes('dec_retract_after_verify')));
    assert.equal(fs.readFileSync(path.join(targetDir, 'deck.bin'), 'utf8'), 'base');

    // Re-verify picks up live empty decision set and allows commit!
    const reVerified = orch.verifyAgentMergeOutput(plan.mergeId);
    assert.equal(reVerified.readyForHumanConfirm, true);
    assert.deepEqual(reVerified.slot.verifiedActiveDecisionIds, []);
    assert.deepEqual(reVerified.slot.mandatoryConstraints, []);
    const committed = await orch.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
      approvalToken: reVerified.slot.approvalToken,
    });
    assert.equal(committed.status, 'committed');
    assert.equal(fs.readFileSync(path.join(targetDir, 'deck.bin'), 'utf8'), 'merged-with-dec2');
  });

  it('10. Stage 7.3 P0-3: reconciles standalone synthetic-node merge crash via isMultiNodeMergeIntent + reconcileMultiNodeMergeRecovery with recordHostActionNode fallback & manifest.json compat', async () => {
    const root = makeTempDir('bp-mmerge-p0-3-restart-');
    const baseDir = path.join(root, 'base');
    const dirA = path.join(root, 'A');
    const dirB = path.join(root, 'B');
    const targetDir = path.join(root, 'target');
    const stagingDir = path.join(root, 'staging');
    const logDir = path.join(root, 'oplog');
    const treePath = path.join(root, 'process-tree.json');
    const decPath = path.join(root, 'human-decisions.json');
    for (const d of [baseDir, dirA, dirB, targetDir]) fs.mkdirSync(d, { recursive: true });

    fs.writeFileSync(path.join(baseDir, 'a.txt'), 'base\n', 'utf8');
    fs.writeFileSync(path.join(dirA, 'a.txt'), 'from A\n', 'utf8');
    fs.writeFileSync(path.join(dirB, 'a.txt'), 'base\n', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'a.txt'), 'base\n', 'utf8');

    const opLog1 = new DurableOperationLog({ logDir });
    // Standalone orchestrator WITHOUT ProcessTreeStore and synthetic selectedNodeIds ['A', 'B'] (Codex §2 restart repro)
    const orch1 = new MultiNodeMergeOrchestrator({ stagingDir, operationLog: opLog1 });
    const plan = await orch1.planMultiNodeMerge({
      mergeId: 'stage73_restart_synth',
      targetGrantId: 'grant_p03',
      targetMountName: 'work',
      targetBranchId: MAIN_BRANCH_ID,
      targetHostPath: targetDir,
      selectedNodeIds: ['A', 'B'],
      snapshotDirOverrides: { base: baseDir, A: dirA, B: dirB },
      instruction: '采用 A 的 a.txt',
    });

    await assert.rejects(
      () =>
        orch1.commitMultiNodeMerge(plan.mergeId, {
          humanConfirmed: true,
          crashHook: (stage) => {
            if (stage === 'after_publish_before_tree') throw new Error('SIMULATED_RESTART_CRASH');
          },
        }),
      /SIMULATED_RESTART_CRASH/,
    );
    assert.equal(fs.readFileSync(path.join(targetDir, 'a.txt'), 'utf8'), 'from A\n');

    // Verify intent classification & explicit bundleKind evidence tag
    const opLog2 = new DurableOperationLog({ logDir });
    const unsettled = opLog2.listIntents({ unsettledOnly: true });
    assert.equal(unsettled.length, 1);
    const intent = unsettled[0]!;
    assert.equal(isMultiNodeMergeIntent(intent), true);
    assert.ok(intent.evidence?.includes('bundleKind=multi_node_merge_dir'));

    // Also test manifest.json fallback compatibility by renaming bundle-manifest.json -> manifest.json
    const bundleManifestPath = path.join(intent.candidatePath!, 'bundle-manifest.json');
    const altManifestPath = path.join(intent.candidatePath!, 'manifest.json');
    fs.renameSync(bundleManifestPath, altManifestPath);
    assert.equal(isMultiNodeMergeIntent(intent), true);

    // Restart into fresh ProcessTreeStore (does NOT contain synthetic nodes 'A' / 'B'!)
    const tree2 = new ProcessTreeStore({ storePath: treePath, draftsDir: path.join(root, 'drafts') });
    const decisions2 = new HumanDecisionStore({ storePath: decPath });
    const checkBefore = verifyMultiNodeMergeIntent(intent, {
      processTree: tree2,
      humanDecisions: decisions2,
    });
    assert.equal(checkBefore.effect, 'executed');

    const report1 = await reconcileMultiNodeMergeRecovery({
      operationLog: opLog2,
      processTree: tree2,
      humanDecisions: decisions2,
    });
    assert.deepEqual(
      report1.entries.map((e) => e.outcome),
      ['reconciled_backfilled'],
    );
    assert.deepEqual(report1.lockedTargets, []);
    assert.equal(report1.requiresHumanReview, false);
    assert.deepEqual(opLog2.getLockedTargets(), []);
    assert.equal(opLog2.getIntent(intent.txId)?.status, 'reconciled');

    const treeNodesAfter1 = tree2.listNodes();
    assert.ok(treeNodesAfter1.some((n) => n.nodeRole === 'merge_commit'));
    assert.ok(decisions2.getDecision(intent.decisionRef!));

    // Double-restart idempotency: second reconcile + direct backfill call produce ZERO duplicates!
    const opLog3 = new DurableOperationLog({ logDir });
    const tree3 = new ProcessTreeStore({ storePath: treePath, draftsDir: path.join(root, 'drafts') });
    const decisions3 = new HumanDecisionStore({ storePath: decPath });
    const report2 = await reconcileMultiNodeMergeRecovery({
      operationLog: opLog3,
      processTree: tree3,
      humanDecisions: decisions3,
    });
    assert.deepEqual(
      report2.entries.map((e) => e.outcome),
      ['already_settled'],
    );
    assert.deepEqual(report2.lockedTargets, []);
    assert.equal(tree3.listNodes().length, treeNodesAfter1.length);
    const idempotentBackfill = await backfillMultiNodeMergeView(intent, 'process_tree', {
      processTree: tree3,
      humanDecisions: decisions3,
    });
    assert.equal(idempotentBackfill.backfilled, true);
    assert.ok(idempotentBackfill.evidence?.startsWith('already_exists:'));
    assert.equal(tree3.listNodes().length, treeNodesAfter1.length);
  });

  it('11. Stage 7.3 P0-3 & P1-2: validates frozen bundle & slot mounts across restarts and compacts/prunes terminal records in plans.json', async () => {
    const root = makeTempDir('bp-mmerge-restart-compact-');
    const baseDir = path.join(root, 'base');
    const dirA = path.join(root, 'A');
    const dirB = path.join(root, 'B');
    const targetDir = path.join(root, 'target');
    const stagingDir = path.join(root, 'staging');
    const logDir = path.join(root, 'oplog');
    for (const d of [baseDir, dirA, dirB, targetDir]) fs.mkdirSync(d, { recursive: true });

    fs.writeFileSync(path.join(baseDir, 'doc.md'), '# Title\nbase line\n', 'utf8');
    fs.writeFileSync(path.join(dirA, 'doc.md'), '# Title\nA line\n', 'utf8');
    fs.writeFileSync(path.join(dirB, 'doc.md'), '# Title\nB line\n', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'doc.md'), '# Title\nbase line\n', 'utf8');

    const opLog = new DurableOperationLog({ logDir });
    const mountTable1 = new DesiredMountTable({
      homeDir: root,
      statePath: path.join(root, 'mt1.json'),
    });
    const orch1 = new MultiNodeMergeOrchestrator({
      stagingDir,
      mountTable: mountTable1,
      operationLog: opLog,
    });

    const plan = await orch1.planMultiNodeMerge({
      mergeId: 'stage73_restart_bundle',
      targetGrantId: 'grant_rc',
      targetMountName: 'work',
      targetHostPath: targetDir,
      selectedNodeIds: ['A', 'B'],
      mergeMode: 'agent_semantic',
      snapshotDirOverrides: { base: baseDir, A: dirA, B: dirB },
      instruction: '语义融合 doc.md',
    });
    const slot1 = orch1.openAgentMergeSlot(plan.mergeId);
    const hp1 = orch1.getAgentMergeSlotHostPaths(plan.mergeId)!;
    fs.writeFileSync(path.join(hp1.outputDir, 'doc.md'), '# Title\nFused line 1\nFused line 2\n', 'utf8');
    orch1.submitAgentMergeOutput(plan.mergeId, { summary: 'fused doc' });
    const verified = orch1.verifyAgentMergeOutput(plan.mergeId);
    assert.equal(verified.slot.status, 'verified_ready');
    assert.ok((verified.slot.verifiedFileDiffs?.[0]?.previewLines?.length ?? 0) > 0);

    // Simulate restart where verified-candidates/ disappeared on disk AND mountTable was recreated fresh!
    const verifiedDir = path.join(stagingDir, plan.mergeId, 'verified-candidates');
    makeWritableRecursive(verifiedDir);
    fs.rmSync(verifiedDir, { recursive: true, force: true });

    const mountTable2 = new DesiredMountTable({
      homeDir: root,
      statePath: path.join(root, 'mt2.json'),
    });
    const orch2 = new MultiNodeMergeOrchestrator({
      stagingDir,
      mountTable: mountTable2,
      operationLog: opLog,
    });
    const reloaded = orch2.getPlan(plan.mergeId)!;
    assert.equal(reloaded.approvalToken, undefined);
    assert.equal(reloaded.agentMergeSlot?.status, 'agent_submitted');
    assert.equal(reloaded.status, 'awaiting_agent_output');
    assert.ok((reloaded.staleReasons?.length ?? 0) > 0);

    // Calling openAgentMergeSlot detects old slot is NOT mounted in mountTable2 and creates a fresh mounted slot!
    const slot2 = orch2.openAgentMergeSlot(plan.mergeId);
    assert.notEqual(slot2.slotId, slot1.slotId);
    assert.ok(mountTable2.getEntryBySlotId(slot2.slotId));

    // Re-write, verify, commit, and verify terminal compaction strips previewLines on disk!
    const hp2 = orch2.getAgentMergeSlotHostPaths(plan.mergeId)!;
    fs.writeFileSync(path.join(hp2.outputDir, 'doc.md'), '# Title\nCommitted line 1\nCommitted line 2\n', 'utf8');
    orch2.submitAgentMergeOutput(plan.mergeId, { summary: 're-fused after restart' });
    const reVerified = orch2.verifyAgentMergeOutput(plan.mergeId);
    const committed = await orch2.commitMultiNodeMerge(plan.mergeId, {
      humanConfirmed: true,
      approvalToken: reVerified.slot.approvalToken,
    });
    assert.equal(committed.status, 'committed');

    const rawRegistry = JSON.parse(fs.readFileSync(path.join(stagingDir, 'plans.json'), 'utf8')) as {
      records: Array<{ plan: { mergeId: string; agentMergeSlot?: { totalVerifiedDiffCount?: number; verifiedFileDiffs?: Array<{ previewLines?: string[] }> } } }>;
    };
    const committedOnDisk = rawRegistry.records.find((r) => r.plan.mergeId === plan.mergeId);
    assert.ok(committedOnDisk);
    assert.equal(committedOnDisk.plan.agentMergeSlot?.totalVerifiedDiffCount, 1);
    assert.equal(committedOnDisk.plan.agentMergeSlot?.verifiedFileDiffs?.[0]?.previewLines, undefined);

    // Verify staged registry byte-cap compaction prunes oldest terminal plans while preserving active plans!
    const compactStaging = path.join(root, 'compact-staging');
    const orchCompact = new MultiNodeMergeOrchestrator({
      stagingDir: compactStaging,
      operationLog: opLog,
      maxRegistryBytes: 4200,
    });
    const t1 = await orchCompact.planMultiNodeMerge({
      mergeId: 'term_1',
      targetGrantId: 'g1',
      targetMountName: 'w',
      targetHostPath: targetDir,
      selectedNodeIds: ['A', 'B'],
      snapshotDirOverrides: { base: baseDir, A: dirA, B: dirB },
      instruction: '旧取消记录 1 ' + 'x'.repeat(200),
    });
    orchCompact.cancelMerge(t1.mergeId, 'cancelled 1');
    const t2 = await orchCompact.planMultiNodeMerge({
      mergeId: 'term_2',
      targetGrantId: 'g1',
      targetMountName: 'w',
      targetHostPath: targetDir,
      selectedNodeIds: ['A', 'B'],
      snapshotDirOverrides: { base: baseDir, A: dirA, B: dirB },
      instruction: '旧取消记录 2 ' + 'y'.repeat(200),
    });
    orchCompact.cancelMerge(t2.mergeId, 'cancelled 2');
    const activePlan = await orchCompact.planMultiNodeMerge({
      mergeId: 'active_keep',
      targetGrantId: 'g1',
      targetMountName: 'w',
      targetHostPath: targetDir,
      selectedNodeIds: ['A', 'B'],
      snapshotDirOverrides: { base: baseDir, A: dirA, B: dirB },
      instruction: '当前活跃计划必须保留',
    });
    const compactBytes = fs.lstatSync(path.join(compactStaging, 'plans.json')).size;
    assert.ok(compactBytes <= 4200);
    assert.ok(orchCompact.getPlan(activePlan.mergeId));
    assert.equal(orchCompact.getPlan(t1.mergeId), null);
  });

  it('12. Stage 7.3 §2D: populates plan.baseResolutionMode accurately for unique_lca, ambiguous_lca (criss-cross DAG), and disjoint_side_by_side', async () => {
    const fx = await createWorkspaceFixture('bp-mmerge-lca-mode-');

    fs.writeFileSync(path.join(fx.workspaceDir, 'note.txt'), 'root\n', 'utf8');
    const rootNode = await fx.sealCheckpoint(MAIN_BRANCH_ID, '根基线', 1);

    // Branch A & Branch B fork from rootNode -> unique_lca
    fs.writeFileSync(path.join(fx.workspaceDir, 'note.txt'), 'A1\n', 'utf8');
    const nodeA = await fx.sealCheckpoint(MAIN_BRANCH_ID, 'A1', 2);

    const brB = fx.tree.recordExploreSlotBranch({ baseNodeId: rootNode.nodeId, label: '分支B' });
    fs.writeFileSync(path.join(fx.workspaceDir, 'note.txt'), 'B1\n', 'utf8');
    const nodeB = await fx.sealCheckpoint(brB.branch.branchId, 'B1', 3);

    const orch = new MultiNodeMergeOrchestrator({
      stagingDir: fx.stagingDir,
      processTree: fx.tree,
      timeMachine: fx.timeMachine,
      mountTable: fx.mountTable,
      operationLog: fx.operationLog,
      resolveGrant: (id) => (id === fx.grant.id ? fx.grant : null),
    });

    const uniquePlan = await orch.planMultiNodeMerge({
      mergeId: 'lca_unique',
      targetGrantId: fx.grant.id,
      targetBranchId: MAIN_BRANCH_ID,
      selectedNodeIds: [nodeA.nodeId, nodeB.nodeId],
      instruction: '',
    });
    assert.equal(uniquePlan.baseResolutionMode, 'unique_lca');
    assert.equal(uniquePlan.baseNodeId, rootNode.nodeId);

    // Create a criss-cross merge DAG: m1 merges [nodeA, nodeB] on main, m2 merges [nodeB, nodeA] on brB
    fs.writeFileSync(path.join(fx.workspaceDir, 'note.txt'), 'M1\n', 'utf8');
    const snapM1 = await fx.timeMachine.createSnapshot(fx.grant, 'M1');
    const m1 = fx.tree.recordMergeNode({
      targetBranchId: MAIN_BRANCH_ID,
      mergeParentNodeIds: [nodeA.nodeId, nodeB.nodeId],
      label: 'M1',
      checkpoint: {
        checkpointId: 'cp_m1',
        seq: 4,
        timestamp: Date.now() + 10,
        label: 'M1',
        trigger: 'manual',
        sharedFolderSnapshots: [
          {
            grantId: fx.grant.id,
            mountName: fx.grant.mountName,
            guestPath: `/Volumes/My Shared Files/${fx.grant.mountName}`,
            snapshotId: snapM1.snapshotId,
            fileCount: snapM1.fileCount,
            method: snapM1.method,
          },
        ],
        changedFileCount: 1,
      },
    });

    fs.writeFileSync(path.join(fx.workspaceDir, 'note.txt'), 'M2\n', 'utf8');
    const snapM2 = await fx.timeMachine.createSnapshot(fx.grant, 'M2');
    const m2 = fx.tree.recordMergeNode({
      targetBranchId: brB.branch.branchId,
      mergeParentNodeIds: [nodeB.nodeId, nodeA.nodeId],
      label: 'M2',
      checkpoint: {
        checkpointId: 'cp_m2',
        seq: 5,
        timestamp: Date.now() + 20,
        label: 'M2',
        trigger: 'manual',
        sharedFolderSnapshots: [
          {
            grantId: fx.grant.id,
            mountName: fx.grant.mountName,
            guestPath: `/Volumes/My Shared Files/${fx.grant.mountName}`,
            snapshotId: snapM2.snapshotId,
            fileCount: snapM2.fileCount,
            method: snapM2.method,
          },
        ],
        changedFileCount: 1,
      },
    });

    const ambig1 = await orch.planMultiNodeMerge({
      mergeId: 'lca_ambig_1',
      targetGrantId: fx.grant.id,
      targetBranchId: MAIN_BRANCH_ID,
      selectedNodeIds: [m1.nodeId, m2.nodeId],
      instruction: '',
    });
    const ambig2 = await orch.planMultiNodeMerge({
      mergeId: 'lca_ambig_2',
      targetGrantId: fx.grant.id,
      targetBranchId: MAIN_BRANCH_ID,
      selectedNodeIds: [m2.nodeId, m1.nodeId],
      instruction: '',
    });
    assert.equal(ambig1.baseResolutionMode, 'ambiguous_lca');
    assert.equal(ambig2.baseResolutionMode, 'ambiguous_lca');
    assert.equal(ambig1.baseNodeId, ambig2.baseNodeId);

    // Disjoint side-by-side (standalone orchestrator with no base override)
    const standalone = new MultiNodeMergeOrchestrator({
      stagingDir: path.join(path.dirname(fx.stagingDir), 'disjoint-staging'),
      operationLog: fx.operationLog,
    });
    const disjointPlan = await standalone.planMultiNodeMerge({
      mergeId: 'lca_disjoint',
      targetGrantId: fx.grant.id,
      targetMountName: fx.grant.mountName,
      targetHostPath: fx.workspaceDir,
      selectedNodeIds: ['X', 'Y'],
      snapshotDirOverrides: { X: fx.workspaceDir, Y: fx.workspaceDir },
      instruction: '',
    });
    assert.equal(disjointPlan.baseResolutionMode, 'disjoint_side_by_side');
    assert.equal(disjointPlan.baseNodeId, null);
  });
});
