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
  createMultiNodeMergeStartupVerifier,
  MultiNodeMergeError,
  MultiNodeMergeOrchestrator,
  parseNaturalLanguageMergeDirective,
  sanitizeMultiNodeMergePlanForPublic,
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
});
