import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  FILE_CANDIDATE_SCOPE_NOTICE,
  type TemplateColumnMapping,
} from '@batonpass/protocol';
import {
  FieldMergeEngine,
  makeCellResolutionKey,
} from '../src/field-merge.js';
import {
  FileCandidateError,
  FileCandidateStore,
} from '../src/file-candidate-store.js';
import { HumanDecisionStore } from '../src/human-decisions.js';
import { DurableOperationLog } from '../src/operation-log.js';
import {
  buildZipBuffer,
  DEFAULT_VISIT_TEMPLATE_V1,
  DEFAULT_VISIT_TEMPLATE_V2,
  parseTemplateWorkbook,
  readZipBuffer,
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
      address: '科技园 1 号楼 12F',
      notes: 'B 公司原备注',
      quoteAmount: '88000',
      quoteQuarter: '2026Q4',
    },
  ];
}

function makeTargetRows(): Array<Record<string, string>> {
  return [
    {
      visitId: 'V17',
      companyId: 'company-a',
      companyName: '公司 A',
      arrivalTime: '09:30',
      walkingSegment: '正门 8 分钟',
      address: '科技园 1 号楼',
      notes: '带访客证',
      quoteAmount: '120000',
      quoteQuarter: '2026Q4',
    },
    {
      visitId: 'V18',
      companyId: 'company-b',
      companyName: '公司 B',
      arrivalTime: '11:00',
      walkingSegment: '东门 5 分钟',
      address: '科技园 1 号楼 12F',
      notes: 'B 公司原备注',
      quoteAmount: '88000',
      quoteQuarter: '2026Q4',
    },
  ];
}

function makeSourceRows(): Array<Record<string, string>> {
  return [
    {
      visitId: 'V17',
      companyId: 'company-a',
      companyName: '公司 A',
      arrivalTime: '09:00',
      walkingSegment: '楼后 3 分钟',
      address: '科技园 1 号楼',
      notes: '前台登记',
      quoteAmount: '120000',
      quoteQuarter: '2026Q4',
    },
    {
      visitId: 'V18',
      companyId: 'company-b',
      companyName: '公司 B',
      arrivalTime: '11:30',
      walkingSegment: '南门 9 分钟',
      address: '科技园 1 号楼 12F',
      notes: '乙支改动不应污染公司 B',
      quoteAmount: '99999',
      quoteQuarter: '2026Q4',
    },
  ];
}

function writeVisitWorkbook(
  filePath: string,
  rows: Array<Record<string, string>>,
  mapping: TemplateColumnMapping = DEFAULT_VISIT_TEMPLATE_V1,
): void {
  const headers = CANONICAL_HEADERS.map((c) => mapping.canonicalToHeader[c] ?? c);
  writeTemplateWorkbook(filePath, {
    sheetName: '拜访路线',
    headers,
    rows,
    mapping,
  });
}

function withTempMergeEnv(
  fn: (ctx: {
    tmpRoot: string;
    sharedDir: string;
    stagingDir: string;
    logDir: string;
    decisionsPath: string;
    candidatesPath: string;
    basePath: string;
    targetPath: string;
    sourcePath: string;
  }) => Promise<void> | void,
): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.bp-m2-field-merge-'));
  const sharedDir = path.join(tmpRoot, 'shared');
  const stagingDir = path.join(tmpRoot, 'private-staging');
  const logDir = path.join(tmpRoot, 'op-log');
  const decisionsPath = path.join(tmpRoot, 'state', 'human-decisions.json');
  const candidatesPath = path.join(tmpRoot, 'state', 'file-candidates.json');
  fs.mkdirSync(sharedDir, { recursive: true });

  const basePath = path.join(tmpRoot, 'base.xlsx');
  const targetPath = path.join(sharedDir, '路线.xlsx');
  const sourcePath = path.join(sharedDir, '路线 · 乙（访客入口）.xlsx');

  writeVisitWorkbook(basePath, makeBaseRows(), DEFAULT_VISIT_TEMPLATE_V1);
  writeVisitWorkbook(targetPath, makeTargetRows(), DEFAULT_VISIT_TEMPLATE_V1);
  writeVisitWorkbook(sourcePath, makeSourceRows(), DEFAULT_VISIT_TEMPLATE_V1);

  return Promise.resolve()
    .then(() =>
      fn({
        tmpRoot,
        sharedDir,
        stagingDir,
        logDir,
        decisionsPath,
        candidatesPath,
        basePath,
        targetPath,
        sourcePath,
      }),
    )
    .finally(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });
}

describe('M2 §2.1: FileCandidateStore (single-file fork inside same authorized directory)', () => {
  it('forks a single file in the same directory with mandatory scope notice, rejects escapes/overwrites, supports honest side-by-side comparison & archive/restore', async () => {
    await withTempMergeEnv(({ tmpRoot, sharedDir, candidatesPath, targetPath }) => {
      // Remove pre-created sourcePath so createFileCandidate creates it fresh
      const candidatePath = path.join(sharedDir, '路线 · 乙（访客入口）.xlsx');
      fs.rmSync(candidatePath, { force: true });

      let clock = 1_760_300_000_000;
      const store = new FileCandidateStore({
        storePath: candidatesPath,
        now: () => (clock += 1_000),
      });

      const created = store.createFileCandidate({
        taskId: 'task_visit_002',
        branchId: 'main',
        sourceFilePath: targetPath,
        candidateLabel: '乙（访客入口）',
        authorizedRootDir: sharedDir,
        declaredPremise: '改用楼后访客入口重新计算步行段',
        creator: 'host-user',
        creatorIdentityStatus: 'host_user',
      });

      assert.equal(created.candidateFileName, '路线 · 乙（访客入口）.xlsx');
      assert.equal(path.dirname(created.candidateFilePath), fs.realpathSync(sharedDir));
      assert.equal(created.scopeNotice, FILE_CANDIDATE_SCOPE_NOTICE);
      assert.equal(created.baselineDigest, sha256File(targetPath));
      assert.equal(sha256File(created.candidateFilePath), created.baselineDigest);
      assert.equal(fs.lstatSync(candidatesPath).mode & 0o777, 0o600);

      // Must refuse overwriting existing file
      assert.throws(
        () =>
          store.createFileCandidate({
            branchId: 'main',
            sourceFilePath: targetPath,
            candidateFileName: '路线 · 乙（访客入口）.xlsx',
            declaredPremise: '重复创建',
            creator: 'host-user',
          }),
        (err: unknown) => err instanceof FileCandidateError && err.code === 'CANDIDATE_EXISTS',
      );

      // Must refuse directory escape in candidateFileName
      assert.throws(
        () =>
          store.createFileCandidate({
            branchId: 'main',
            sourceFilePath: targetPath,
            candidateFileName: '../escaped.xlsx',
            declaredPremise: '逃逸测试',
            creator: 'host-user',
          }),
        (err: unknown) =>
          err instanceof FileCandidateError && err.code === 'INVALID_CANDIDATE_NAME',
      );

      // Must refuse source outside authorizedRootDir
      const outsideDir = path.join(tmpRoot, 'other-dir');
      fs.mkdirSync(outsideDir, { recursive: true });
      assert.throws(
        () =>
          store.createFileCandidate({
            branchId: 'main',
            sourceFilePath: targetPath,
            candidateLabel: '越权测试',
            authorizedRootDir: outsideDir,
            declaredPremise: '越权根目录',
            creator: 'host-user',
          }),
        (err: unknown) => err instanceof FileCandidateError && err.code === 'PATH_ESCAPE',
      );

      // Must refuse Library/Caches registry path
      assert.throws(
        () =>
          new FileCandidateStore({
            storePath: path.join(os.homedir(), 'Library', 'Caches', 'file-candidates.json'),
          }),
        (err: unknown) =>
          err instanceof FileCandidateError && err.code === 'UNSAFE_STORAGE_PATH',
      );

      // Side-by-side comparison returns declared premises & input versions, NEVER "各支从未改过"
      const comparison = store.buildSideBySideComparison(targetPath, [created.candidateId], {
        sourceDeclaredPremise: '按注册地址正门排路',
        sourceLabel: '甲（当前路线）',
      });
      assert.equal(comparison.routes.length, 2);
      assert.equal(comparison.routes[0]?.declaredPremise, '按注册地址正门排路');
      assert.equal(comparison.routes[1]?.declaredPremise, '改用楼后访客入口重新计算步行段');
      assert.equal(comparison.sharedStartingInputDigest, created.baselineDigest);
      assert.equal(comparison.scopeNotice, FILE_CANDIDATE_SCOPE_NOTICE);
      const serialized = JSON.stringify(comparison);
      assert.equal(serialized.includes('从未改过'), false);
      assert.equal(serialized.includes('never modified'), false);

      // Archive with rejectedReason persists across restart and can be restored
      const archived = store.archiveCandidate(created.candidateId, '仅取步行段后已收口淘汰');
      assert.equal(archived.status, 'archived');
      assert.equal(archived.rejectedReason, '仅取步行段后已收口淘汰');
      assert.equal(fs.existsSync(created.candidateFilePath), true);

      const reloaded = new FileCandidateStore({ storePath: candidatesPath });
      const fetched = reloaded.getCandidate(created.candidateId);
      assert.ok(fetched);
      assert.equal(fetched.status, 'archived');
      assert.equal(fetched.rejectedReason, '仅取步行段后已收口淘汰');

      const restored = reloaded.restoreCandidate(created.candidateId);
      assert.equal(restored.status, 'active');
    });
  });
});

describe('M2 §2.2: FieldMergeEngine (Codex §2.2 table, 3 deformations, hazards, conflicts, drift, idempotency, decisions, crash recovery)', () => {
  it('executes exact Codex §2.2 table on real .xlsx: keeps 09:30 & 带访客证, cherry-picks 楼后 3 分钟, preserves Company B untouched', async () => {
    await withTempMergeEnv(({ stagingDir, logDir, decisionsPath, basePath, targetPath, sourcePath }) => {
      const engine = new FieldMergeEngine();
      const opLog = new DurableOperationLog({ logDir });
      const decisionStore = new HumanDecisionStore({ storePath: decisionsPath });

      const plan = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [
          { visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' },
        ],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V1,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        privateStagingDir: stagingDir,
      });

      assert.equal(plan.status, 'ready_to_approve');
      assert.equal(plan.items.length, 1);
      assert.equal(plan.items[0]?.outcome, 'clean_apply');
      assert.equal(plan.items[0]?.baseValue, '正门 8 分钟');
      assert.equal(plan.items[0]?.targetValue, '正门 8 分钟');
      assert.equal(plan.items[0]?.sourceValue, '楼后 3 分钟');
      assert.equal(plan.items[0]?.chosenValue, '楼后 3 分钟');
      assert.ok(plan.privateDraftPath && fs.existsSync(plan.privateDraftPath));

      // Preserved preview must explicitly cover V17 arrivalTime/notes AND all of V18 company-b
      assert.ok(
        plan.preservedFieldsSummary.some(
          (p) => p.visitId === 'V17' && p.companyId === 'company-a' && p.field === 'arrivalTime' && p.value === '09:30',
        ),
      );
      assert.ok(
        plan.preservedFieldsSummary.some(
          (p) => p.visitId === 'V17' && p.companyId === 'company-a' && p.field === 'notes' && p.value === '带访客证',
        ),
      );
      assert.ok(
        plan.preservedFieldsSummary.some(
          (p) => p.visitId === 'V18' && p.companyId === 'company-b' && p.field === 'notes' && p.value === 'B 公司原备注',
        ),
      );

      const committed = engine.commitFieldCherryPick({
        plan,
        approvedAt: Date.now(),
        approvalGrantGeneration: 2,
        operationLog: opLog,
        verifyGrantValid: (gen) => gen === 2,
        branchId: 'main',
        taskId: 'task_visit_002',
        recordHumanDecision: (payload) => decisionStore.recordDecision(payload),
      });

      assert.equal(committed.status, 'committed');
      assert.equal(committed.readbackVerified, true);
      assert.equal(committed.decisionPayload?.source, 'human_cherrypick');
      assert.equal(committed.decisionPayload?.provenance, 'human_verified');
      assert.equal(committed.decisionPayload?.status, 'confirmed');
      assert.equal(opLog.getIntent(committed.txId!)?.status, 'reconciled');

      // Re-parse actual written .xlsx from disk
      const parsed = parseTemplateWorkbook(targetPath, { mapping: DEFAULT_VISIT_TEMPLATE_V1 });
      assert.equal(parsed.status, 'ok');
      assert.equal(parsed.rows.length, 2);

      const rowA = parsed.rows.find((r) => r.visitId === 'V17' && r.companyId === 'company-a')!;
      const rowB = parsed.rows.find((r) => r.visitId === 'V18' && r.companyId === 'company-b')!;
      assert.equal(rowA.fields.arrivalTime, '09:30');
      assert.equal(rowA.fields.walkingSegment, '楼后 3 分钟');
      assert.equal(rowA.fields.notes, '带访客证');

      // Company B MUST be 100% preserved verbatim
      assert.equal(rowB.fields.arrivalTime, '11:00');
      assert.equal(rowB.fields.walkingSegment, '东门 5 分钟');
      assert.equal(rowB.fields.notes, 'B 公司原备注');
      assert.equal(rowB.fields.quoteAmount, '88000');
    });
  });

  it('survives all 3 mandatory Codex §2.2 deformations: (1) swapped rows, (2) template V1->V2 switch, (3) another company placed at original row number', async () => {
    // Deformation 1: Two rows swapped in source & target
    await withTempMergeEnv(({ stagingDir, logDir, basePath, targetPath, sourcePath }) => {
      const engine = new FieldMergeEngine();
      const opLog = new DurableOperationLog({ logDir });

      writeVisitWorkbook(sourcePath, [...makeSourceRows()].reverse(), DEFAULT_VISIT_TEMPLATE_V1);
      writeVisitWorkbook(targetPath, [...makeTargetRows()].reverse(), DEFAULT_VISIT_TEMPLATE_V1);

      const plan = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' }],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V1,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        privateStagingDir: stagingDir,
      });
      assert.equal(plan.status, 'ready_to_approve');
      const res = engine.commitFieldCherryPick({
        plan,
        approvedAt: Date.now(),
        operationLog: opLog,
        verifyGrantValid: () => true,
      });
      assert.equal(res.status, 'committed');

      const parsed = parseTemplateWorkbook(targetPath, { mapping: DEFAULT_VISIT_TEMPLATE_V1 });
      assert.equal(parsed.status, 'ok');
      const rowA = parsed.rows.find((r) => r.visitId === 'V17' && r.companyId === 'company-a')!;
      const rowB = parsed.rows.find((r) => r.visitId === 'V18' && r.companyId === 'company-b')!;
      assert.equal(rowA.fields.arrivalTime, '09:30');
      assert.equal(rowA.fields.walkingSegment, '楼后 3 分钟');
      assert.equal(rowA.fields.notes, '带访客证');
      assert.equal(rowB.fields.walkingSegment, '东门 5 分钟');
      assert.equal(rowB.fields.notes, 'B 公司原备注');
    });

    // Deformation 2: Template switch V1 -> V2 (source in V1, target switched to V2 Chinese headers AND outputMapping V1->V2)
    await withTempMergeEnv(({ stagingDir, logDir, basePath, targetPath, sourcePath }) => {
      const engine = new FieldMergeEngine();
      const opLog = new DurableOperationLog({ logDir });

      // Target is already V2 (reordered columns too!) while base & source are V1
      const v2ReorderedHeaders = [
        '公司编号',
        '拜访编号',
        '现场备注',
        '步行路线段',
        '预计到达时间',
        '公司名称',
        '拜访地址',
        '报价金额',
        '报价季度',
      ];
      writeTemplateWorkbook(targetPath, {
        sheetName: '拜访路线V2',
        headers: v2ReorderedHeaders,
        rows: makeTargetRows(),
        mapping: DEFAULT_VISIT_TEMPLATE_V2,
      });

      const plan = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' }],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V2,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        outputMapping: DEFAULT_VISIT_TEMPLATE_V2,
        strictMapping: true,
        privateStagingDir: stagingDir,
      });
      assert.equal(plan.status, 'ready_to_approve');
      const res = engine.commitFieldCherryPick({
        plan,
        approvedAt: Date.now(),
        operationLog: opLog,
        verifyGrantValid: () => true,
      });
      assert.equal(res.status, 'committed');

      const parsedV2 = parseTemplateWorkbook(targetPath, {
        mapping: DEFAULT_VISIT_TEMPLATE_V2,
        strictMapping: true,
      });
      assert.equal(parsedV2.status, 'ok');
      assert.ok(parsedV2.headers.includes('步行路线段'));
      assert.ok(parsedV2.headers.includes('预计到达时间'));
      const rowA = parsedV2.rows.find((r) => r.visitId === 'V17' && r.companyId === 'company-a')!;
      const rowB = parsedV2.rows.find((r) => r.visitId === 'V18' && r.companyId === 'company-b')!;
      assert.equal(rowA.fields.arrivalTime, '09:30');
      assert.equal(rowA.fields.walkingSegment, '楼后 3 分钟');
      assert.equal(rowA.fields.notes, '带访客证');
      assert.equal(rowB.fields.notes, 'B 公司原备注');
      assert.equal(rowB.fields.quoteAmount, '88000');
    });

    // Deformation 3: Another company (V19/company-c) placed at original row 2 where V17/company-a used to sit!
    await withTempMergeEnv(({ stagingDir, logDir, basePath, targetPath, sourcePath }) => {
      const engine = new FieldMergeEngine();
      const opLog = new DurableOperationLog({ logDir });

      const companyCRow = {
        visitId: 'V19',
        companyId: 'company-c',
        companyName: '公司 C（占位行）',
        arrivalTime: '08:00',
        walkingSegment: '错误公司入口 99 分钟',
        address: '其他大厦',
        notes: '绝不能串到公司 A',
        quoteAmount: '55555',
        quoteQuarter: '2026Q4',
      };
      // Put company C at row 2 in source, pushing V17/company-a down to row 4
      writeVisitWorkbook(
        sourcePath,
        [companyCRow, makeSourceRows()[1]!, makeSourceRows()[0]!],
        DEFAULT_VISIT_TEMPLATE_V1,
      );

      const plan = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' }],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V1,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        privateStagingDir: stagingDir,
      });
      assert.equal(plan.status, 'ready_to_approve');
      assert.equal(plan.items[0]?.chosenValue, '楼后 3 分钟');

      const res = engine.commitFieldCherryPick({
        plan,
        approvedAt: Date.now(),
        operationLog: opLog,
        verifyGrantValid: () => true,
      });
      assert.equal(res.status, 'committed');

      const parsed = parseTemplateWorkbook(targetPath, { mapping: DEFAULT_VISIT_TEMPLATE_V1 });
      assert.equal(parsed.status, 'ok');
      const rowA = parsed.rows.find((r) => r.visitId === 'V17' && r.companyId === 'company-a')!;
      assert.equal(rowA.fields.walkingSegment, '楼后 3 分钟');
      assert.equal(rowA.fields.arrivalTime, '09:30');
      assert.equal(rowA.fields.notes, '带访客证');
    });
  });

  it('halts at needs_identification on duplicate IDs and OOXML formulas, preserving originals untouched', async () => {
    await withTempMergeEnv(({ stagingDir, logDir, basePath, targetPath, sourcePath }) => {
      const engine = new FieldMergeEngine();
      const opLog = new DurableOperationLog({ logDir });
      const targetBeforeDigest = sha256File(targetPath);

      // Case A: Duplicate (visitId, companyId) in source
      writeVisitWorkbook(
        sourcePath,
        [makeSourceRows()[0]!, { ...makeSourceRows()[0]!, walkingSegment: '重复行冲突' }],
        DEFAULT_VISIT_TEMPLATE_V1,
      );
      const dupPlan = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' }],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V1,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        privateStagingDir: stagingDir,
      });
      assert.equal(dupPlan.status, 'needs_identification');
      assert.ok(dupPlan.hazards?.includes('duplicate_identity_key'));
      assert.equal(dupPlan.privateDraftPath, undefined);

      const dupCommit = engine.commitFieldCherryPick({
        plan: dupPlan,
        approvedAt: Date.now(),
        operationLog: opLog,
        verifyGrantValid: () => true,
      });
      assert.equal(dupCommit.status, 'rejected_needs_identification');
      assert.equal(sha256File(targetPath), targetBeforeDigest);

      // Case B: Formula injected into source workbook XML
      writeVisitWorkbook(sourcePath, makeSourceRows(), DEFAULT_VISIT_TEMPLATE_V1);
      const entries = readZipBuffer(fs.readFileSync(sourcePath));
      const sheetXml = entries.get('xl/worksheets/sheet1.xml')!.toString('utf8');
      entries.set(
        'xl/worksheets/sheet1.xml',
        Buffer.from(
          sheetXml.replace('</sheetData>', '<row r="5"><c r="H5"><f>SUM(H2:H3)</f><v>208000</v></c></row></sheetData>'),
          'utf8',
        ),
      );
      fs.writeFileSync(
        sourcePath,
        buildZipBuffer(Array.from(entries.entries()).map(([name, data]) => ({ name, data }))),
      );

      const formulaPlan = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' }],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V1,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        privateStagingDir: stagingDir,
      });
      assert.equal(formulaPlan.status, 'needs_identification');
      assert.ok(formulaPlan.hazards?.includes('formula_detected'));
      assert.equal(sha256File(targetPath), targetBeforeDigest);
    });
  });

  it('keeps both-changed conflicts strictly in private comparison area (never writes shared dir, never advances target, never writes human_cherrypick) until explicit human resolution', async () => {
    await withTempMergeEnv(({ sharedDir, stagingDir, logDir, decisionsPath, basePath, targetPath, sourcePath }) => {
      const engine = new FieldMergeEngine();
      const opLog = new DurableOperationLog({ logDir });
      const decisionStore = new HumanDecisionStore({ storePath: decisionsPath });

      // Both target and source modified walkingSegment relative to base ('正门 8 分钟')
      const targetConflictRows = makeTargetRows();
      targetConflictRows[0]!.walkingSegment = '西门 6 分钟';
      writeVisitWorkbook(targetPath, targetConflictRows, DEFAULT_VISIT_TEMPLATE_V1);

      const targetBeforeDigest = sha256File(targetPath);
      const sharedFilesBefore = fs.readdirSync(sharedDir).sort();

      const plan = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' }],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V1,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        privateStagingDir: stagingDir,
      });

      assert.equal(plan.status, 'hold_conflict');
      assert.equal(plan.items[0]?.outcome, 'hold_conflict');
      assert.equal(plan.privateDraftPath, undefined);
      assert.deepEqual(fs.readdirSync(sharedDir).sort(), sharedFilesBefore);
      assert.equal(sha256File(targetPath), targetBeforeDigest);

      // Attempting commit without explicit conflict resolution MUST fail-closed with zero writes
      const rejected = engine.commitFieldCherryPick({
        plan,
        approvedAt: Date.now(),
        operationLog: opLog,
        verifyGrantValid: () => true,
        recordHumanDecision: (payload) => decisionStore.recordDecision(payload),
      });
      assert.equal(rejected.status, 'rejected_unresolved_conflict');
      assert.equal(sha256File(targetPath), targetBeforeDigest);
      assert.equal(decisionStore.listDecisions().length, 0);
      assert.equal(opLog.listIntents().length, 0);

      // Once human explicitly picks 'take_source', commit succeeds and records human_cherrypick
      const resolvedKey = makeCellResolutionKey('V17', 'company-a', 'walkingSegment');
      const resolvedCommit = engine.commitFieldCherryPick({
        plan,
        approvedAt: Date.now(),
        conflictResolutions: {
          [resolvedKey]: { choice: 'take_source' },
        },
        operationLog: opLog,
        verifyGrantValid: () => true,
        recordHumanDecision: (payload) => decisionStore.recordDecision(payload),
      });
      assert.equal(resolvedCommit.status, 'committed');
      assert.equal(decisionStore.listDecisions().length, 1);
      assert.equal(decisionStore.listDecisions()[0]?.source, 'human_cherrypick');

      const parsed = parseTemplateWorkbook(targetPath, { mapping: DEFAULT_VISIT_TEMPLATE_V1 });
      assert.equal(parsed.status, 'ok');
      assert.equal(
        parsed.rows.find((r) => r.visitId === 'V17')?.fields.walkingSegment,
        '楼后 3 分钟',
      );
    });
  });

  it('discards approval and refuses commit if target file is saved/modified after preview (post-preview Save-As), grant revoked, or scope mismatched', async () => {
    await withTempMergeEnv(({ stagingDir, logDir, basePath, targetPath, sourcePath }) => {
      const engine = new FieldMergeEngine();
      const opLog = new DurableOperationLog({ logDir });

      const plan = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' }],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V1,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        privateStagingDir: stagingDir,
      });
      assert.equal(plan.status, 'ready_to_approve');

      // Scope mismatch rejection
      const scopeMismatch = engine.commitFieldCherryPick({
        plan,
        approvedAt: Date.now(),
        approvedSelection: [{ visitId: 'V17', companyId: 'company-a', field: 'notes' }],
        operationLog: opLog,
        verifyGrantValid: () => true,
      });
      assert.equal(scopeMismatch.status, 'rejected_scope_mismatch');

      // Revoked grant rejection
      const revokedGrant = engine.commitFieldCherryPick({
        plan,
        approvedAt: Date.now(),
        approvalGrantGeneration: 9,
        operationLog: opLog,
        verifyGrantValid: () => ({ valid: false, reason: 'grant revoked' }),
      });
      assert.equal(revokedGrant.status, 'rejected_grant_invalid');

      // Post-preview Save-As: user/guest saves a new edit into targetPath after preview
      const postPreviewRows = makeTargetRows();
      postPreviewRows[0]!.notes = '预览后另存的新备注';
      writeVisitWorkbook(targetPath, postPreviewRows, DEFAULT_VISIT_TEMPLATE_V1);
      const savedAfterPreviewDigest = sha256File(targetPath);

      const staleCommit = engine.commitFieldCherryPick({
        plan,
        approvedAt: Date.now(),
        operationLog: opLog,
        verifyGrantValid: () => true,
      });
      assert.equal(staleCommit.status, 'rejected_stale_target');
      assert.equal(sha256File(targetPath), savedAfterPreviewDigest);

      // Also test drift caught inside pre-publish recheck window (after intent saved)
      const plan2 = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' }],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V1,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        privateStagingDir: stagingDir,
      });
      let raceDigest = '';
      const lateDrift = engine.commitFieldCherryPick({
        plan: plan2,
        approvedAt: Date.now(),
        operationLog: opLog,
        verifyGrantValid: () => true,
        beforePrePublishRecheck: () => {
          const r = makeTargetRows();
          r[0]!.notes = '发布前最后一刻另存';
          writeVisitWorkbook(targetPath, r, DEFAULT_VISIT_TEMPLATE_V1);
          raceDigest = sha256File(targetPath);
        },
      });
      assert.equal(lateDrift.status, 'rejected_stale_target');
      assert.equal(sha256File(targetPath), raceDigest);
      assert.equal(opLog.getIntent(lateDrift.txId!)?.status, 'cancelled');
    });
  });

  it('is strictly idempotent on second cherry-pick of the same change (no_op, zero duplicate adoption records)', async () => {
    await withTempMergeEnv(({ stagingDir, logDir, decisionsPath, basePath, targetPath, sourcePath }) => {
      const engine = new FieldMergeEngine();
      const opLog = new DurableOperationLog({ logDir });
      const decisionStore = new HumanDecisionStore({ storePath: decisionsPath });

      const plan1 = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' }],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V1,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        privateStagingDir: stagingDir,
      });
      const c1 = engine.commitFieldCherryPick({
        plan: plan1,
        approvedAt: Date.now(),
        operationLog: opLog,
        verifyGrantValid: () => true,
        recordHumanDecision: (payload) => decisionStore.recordDecision(payload),
      });
      assert.equal(c1.status, 'committed');
      assert.equal(decisionStore.listDecisions().length, 1);

      // Replaying commit with the exact same plan returns no_op without duplicate decision
      const replay = engine.commitFieldCherryPick({
        plan: plan1,
        approvedAt: Date.now(),
        operationLog: opLog,
        verifyGrantValid: () => true,
        recordHumanDecision: (payload) => decisionStore.recordDecision(payload),
      });
      assert.equal(replay.status, 'no_op');
      assert.equal(replay.alreadyApplied, true);
      assert.equal(decisionStore.listDecisions().length, 1);

      // Re-planning after first commit yields skip_already_equal -> no_op
      const plan2 = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' }],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V1,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        privateStagingDir: stagingDir,
      });
      assert.equal(plan2.status, 'no_op');
      assert.equal(plan2.items[0]?.outcome, 'skip_already_equal');
      const c2 = engine.commitFieldCherryPick({
        plan: plan2,
        approvedAt: Date.now(),
        operationLog: opLog,
        verifyGrantValid: () => true,
        recordHumanDecision: (payload) => decisionStore.recordDecision(payload),
      });
      assert.equal(c2.status, 'no_op');
      assert.equal(decisionStore.listDecisions().length, 1);
    });
  });

  it('surfaces active human decision conflicts without silently reverting values after template switch or merge', async () => {
    await withTempMergeEnv(({ stagingDir, logDir, decisionsPath, basePath, targetPath, sourcePath }) => {
      const engine = new FieldMergeEngine();
      const opLog = new DurableOperationLog({ logDir });
      const decisionStore = new HumanDecisionStore({ storePath: decisionsPath });

      // Confirmed active human decision: V17/company-a arrivalTime = '09:30'
      const confirmedDecision = decisionStore.recordDecision({
        source: 'human_edit',
        provenance: 'human_verified',
        status: 'confirmed',
        scope: 'this_task',
        taskId: 'task_visit_002',
        objectId: 'V17:company-a',
        targetObject: 'arrivalTime',
        value: '09:30',
        branchId: 'main',
        summary: '第一站已改成 09:30，仅这次拜访',
      });
      // Non-verified observed edit should NOT create false confirmed decision conflicts
      const observedDecision = decisionStore.recordDecision({
        source: 'human_edit',
        provenance: 'system_observed',
        status: 'observed',
        scope: 'this_task',
        objectId: 'V17:company-a',
        targetObject: 'notes',
        value: '某次未确认观察',
        branchId: 'main',
        summary: '仅观察',
      });

      // Template-switched target inadvertently reverted arrivalTime back to 09:00
      const revertedTargetRows = makeTargetRows();
      revertedTargetRows[0]!.arrivalTime = '09:00';
      writeVisitWorkbook(targetPath, revertedTargetRows, DEFAULT_VISIT_TEMPLATE_V2);

      const plan = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' }],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V2,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        outputMapping: DEFAULT_VISIT_TEMPLATE_V2,
        activeDecisions: [confirmedDecision, observedDecision],
        privateStagingDir: stagingDir,
      });

      assert.equal(plan.status, 'ready_to_approve');
      // Must flag conflict with confirmed 09:30 decision, NOT observedDecision
      assert.equal(plan.decisionConflicts.length, 1);
      assert.equal(plan.decisionConflicts[0]?.decisionId, confirmedDecision.decisionId);
      assert.equal(plan.decisionConflicts[0]?.decisionValue, '09:30');
      assert.equal(plan.decisionConflicts[0]?.incomingValue, '09:00');
      assert.ok(plan.decisionConflicts[0]?.message.includes('未自动改回'));

      // Commit MUST NOT silently overwrite arrivalTime back to '09:30'
      const committed = engine.commitFieldCherryPick({
        plan,
        approvedAt: Date.now(),
        operationLog: opLog,
        verifyGrantValid: () => true,
      });
      assert.equal(committed.status, 'committed');
      assert.equal(committed.decisionConflicts.length, 1);

      const parsed = parseTemplateWorkbook(targetPath, { mapping: DEFAULT_VISIT_TEMPLATE_V2 });
      assert.equal(parsed.status, 'ok');
      const rowA = parsed.rows.find((r) => r.visitId === 'V17' && r.companyId === 'company-a')!;
      assert.equal(rowA.fields.arrivalTime, '09:00');
      assert.equal(rowA.fields.walkingSegment, '楼后 3 分钟');
    });
  });

  it('passes all 3 crash-injection interruption points with double-restart identical reconciliation and locks on concurrent post-crash human edit', async () => {
    // Interruption point 1: after intent saved, BEFORE publish
    await withTempMergeEnv(async ({ stagingDir, logDir, basePath, targetPath, sourcePath }) => {
      const engine = new FieldMergeEngine();
      const opLog = new DurableOperationLog({ logDir });
      const beforeDigest = sha256File(targetPath);

      const plan = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' }],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V1,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        privateStagingDir: stagingDir,
      });

      assert.throws(
        () =>
          engine.commitFieldCherryPick({
            plan,
            approvedAt: Date.now(),
            operationLog: opLog,
            verifyGrantValid: () => true,
            crashHook: (stage) => {
              if (stage === 'after_intent_saved') throw new Error('CRASH_AFTER_INTENT');
            },
          }),
        /CRASH_AFTER_INTENT/,
      );
      assert.equal(sha256File(targetPath), beforeDigest);

      const restart1 = new DurableOperationLog({ logDir });
      const rep1 = await restart1.reconcileOnStartup({
        verifyIntent: (intent) => ({ observedTargetDigest: sha256File(intent.targetRef) }),
      });
      assert.equal(rep1.entries.length, 1);
      assert.equal(rep1.entries[0]?.outcome, 'cancelled_not_executed');

      const restart2 = new DurableOperationLog({ logDir });
      let verifyCallsOnSecondRestart = 0;
      const rep2 = await restart2.reconcileOnStartup({
        verifyIntent: (intent) => {
          verifyCallsOnSecondRestart += 1;
          return { observedTargetDigest: sha256File(intent.targetRef) };
        },
      });
      assert.equal(rep2.entries.length, 1);
      assert.equal(rep2.entries[0]?.outcome, 'already_settled');
      assert.equal(verifyCallsOnSecondRestart, 0);
      assert.equal(restart2.listIntents()[0]?.status, 'cancelled');
    });

    // Interruption point 2: after version published, BEFORE human decision persisted
    await withTempMergeEnv(async ({ stagingDir, logDir, decisionsPath, basePath, targetPath, sourcePath }) => {
      const engine = new FieldMergeEngine();
      const opLog = new DurableOperationLog({ logDir });
      const decisionStore = new HumanDecisionStore({ storePath: decisionsPath });

      const plan = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' }],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V1,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        privateStagingDir: stagingDir,
      });

      assert.throws(
        () =>
          engine.commitFieldCherryPick({
            plan,
            approvedAt: Date.now(),
            operationLog: opLog,
            verifyGrantValid: () => true,
            recordHumanDecision: (payload) => decisionStore.recordDecision(payload),
            crashHook: (stage) => {
              if (stage === 'after_publish_before_decision') {
                throw new Error('CRASH_BEFORE_DECISION');
              }
            },
          }),
        /CRASH_BEFORE_DECISION/,
      );
      assert.equal(decisionStore.listDecisions().length, 0);

      const reconcileOnce = async () => {
        const log = new DurableOperationLog({ logDir });
        const ds = new HumanDecisionStore({ storePath: decisionsPath });
        let backfillCalls = 0;
        const report = await log.reconcileOnStartup({
          verifyIntent: (intent) => ({
            observedTargetDigest: sha256File(intent.targetRef),
            alreadyBackfilledViews: ds.listDecisions().some((d) => d.decisionId === intent.decisionRef)
              ? ['human_decisions']
              : [],
          }),
          backfillView: (intent, view) => {
            backfillCalls += 1;
            if (view === 'human_decisions' && intent.decisionRef) {
              if (!ds.listDecisions().some((d) => d.decisionId === intent.decisionRef)) {
                ds.recordDecision({
                  decisionId: intent.decisionRef,
                  source: 'human_cherrypick',
                  provenance: 'human_verified',
                  status: 'confirmed',
                  scope: 'this_task',
                  objectId: 'V17:company-a',
                  branchId: 'main',
                  summary: '局部带回：V17/company-a.walkingSegment -> 楼后 3 分钟',
                });
              }
            }
          },
        });
        return { log, ds, report, backfillCalls };
      };

      const r1 = await reconcileOnce();
      assert.equal(r1.report.entries.length, 1);
      assert.equal(r1.report.entries[0]?.outcome, 'reconciled_backfilled');
      assert.equal(r1.backfillCalls, 1);
      assert.equal(r1.ds.listDecisions().length, 1);

      const r2 = await reconcileOnce();
      assert.equal(r2.report.entries.length, 1);
      assert.equal(r2.report.entries[0]?.outcome, 'already_settled');
      assert.equal(r2.backfillCalls, 0);
      assert.equal(r2.ds.listDecisions().length, 1);
      assert.equal(r2.log.listIntents()[0]?.status, 'reconciled');
    });

    // Interruption point 3a: after decision persisted, BEFORE markReconciled -> double restart reconciles cleanly with zero duplicate decisions
    await withTempMergeEnv(async ({ stagingDir, logDir, decisionsPath, basePath, targetPath, sourcePath }) => {
      const engine = new FieldMergeEngine();
      const opLog = new DurableOperationLog({ logDir });
      const decisionStore = new HumanDecisionStore({ storePath: decisionsPath });

      const plan = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' }],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V1,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        privateStagingDir: stagingDir,
      });

      assert.throws(
        () =>
          engine.commitFieldCherryPick({
            plan,
            approvedAt: Date.now(),
            operationLog: opLog,
            verifyGrantValid: () => true,
            recordHumanDecision: (payload) => decisionStore.recordDecision(payload),
            crashHook: (stage) => {
              if (stage === 'after_decision_before_reconcile') {
                throw new Error('CRASH_BEFORE_RECONCILE');
              }
            },
          }),
        /CRASH_BEFORE_RECONCILE/,
      );
      assert.equal(decisionStore.listDecisions().length, 1);

      const r1Log = new DurableOperationLog({ logDir });
      const r1Ds = new HumanDecisionStore({ storePath: decisionsPath });
      let backfillCalled = 0;
      const rep1 = await r1Log.reconcileOnStartup({
        verifyIntent: (intent) => ({
          observedTargetDigest: sha256File(intent.targetRef),
          alreadyBackfilledViews: r1Ds.listDecisions().some((d) => d.decisionId === intent.decisionRef)
            ? ['human_decisions']
            : [],
        }),
        backfillView: () => {
          backfillCalled += 1;
        },
      });
      assert.equal(rep1.entries.length, 1);
      assert.equal(rep1.entries[0]?.outcome, 'reconciled_backfilled');
      assert.equal(backfillCalled, 0);
      assert.equal(r1Ds.listDecisions().length, 1);

      const r2Log = new DurableOperationLog({ logDir });
      const rep2 = await r2Log.reconcileOnStartup({
        verifyIntent: (intent) => ({ observedTargetDigest: sha256File(intent.targetRef) }),
      });
      assert.equal(rep2.entries.length, 1);
      assert.equal(rep2.entries[0]?.outcome, 'already_settled');
      assert.equal(r2Log.listIntents()[0]?.status, 'reconciled');
    });

    // Interruption point 3b: concurrent manual edit to target file after crash -> must lock target, NEVER roll back!
    await withTempMergeEnv(async ({ stagingDir, logDir, decisionsPath, basePath, targetPath, sourcePath }) => {
      const engine = new FieldMergeEngine();
      const opLog = new DurableOperationLog({ logDir });
      const decisionStore = new HumanDecisionStore({ storePath: decisionsPath });

      const plan = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' }],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V1,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        privateStagingDir: stagingDir,
      });

      assert.throws(
        () =>
          engine.commitFieldCherryPick({
            plan,
            approvedAt: Date.now(),
            operationLog: opLog,
            verifyGrantValid: () => true,
            recordHumanDecision: (payload) => decisionStore.recordDecision(payload),
            crashHook: (stage) => {
              if (stage === 'after_decision_before_reconcile') {
                throw new Error('CRASH_BEFORE_RECONCILE');
              }
            },
          }),
        /CRASH_BEFORE_RECONCILE/,
      );
      assert.equal(decisionStore.listDecisions().length, 1);

      // Simulate concurrent manual edit to target file before restart -> must lock target, NEVER roll back!
      const manualRows = makeTargetRows();
      manualRows[0]!.walkingSegment = '崩溃后人工手动改写的新值';
      writeVisitWorkbook(targetPath, manualRows, DEFAULT_VISIT_TEMPLATE_V1);
      const manualDigest = sha256File(targetPath);

      const restartedLog = new DurableOperationLog({ logDir });
      const rep = await restartedLog.reconcileOnStartup({
        verifyIntent: (intent) => ({ observedTargetDigest: sha256File(intent.targetRef) }),
      });
      assert.equal(rep.entries.length, 1);
      assert.equal(rep.entries[0]?.outcome, 'indeterminate_locked');
      assert.equal(restartedLog.isTargetLocked(targetPath), true);
      assert.equal(sha256File(targetPath), manualDigest);

      // Subsequent commit against locked target is strictly rejected!
      const blocked = engine.commitFieldCherryPick({
        plan,
        approvedAt: Date.now(),
        operationLog: restartedLog,
        verifyGrantValid: () => true,
      });
      assert.equal(blocked.status, 'rejected_target_locked');
    });
  });

  it('handles skip_unchanged (source === base) as no_op, rejects Library/Caches staging dir, and halts on multiple_worksheets', async () => {
    await withTempMergeEnv(({ stagingDir, basePath, targetPath, sourcePath }) => {
      const engine = new FieldMergeEngine();

      // Selecting arrivalTime where source === base ('09:00') and target changed ('09:30') -> skip_unchanged -> no_op
      const unchangedPlan = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'arrivalTime' }],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V1,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        privateStagingDir: stagingDir,
      });
      assert.equal(unchangedPlan.status, 'no_op');
      assert.equal(unchangedPlan.items[0]?.outcome, 'skip_unchanged');
      assert.equal(unchangedPlan.items[0]?.chosenValue, '09:30');

      // Refuses ~/Library/Caches as privateStagingDir
      assert.throws(
        () =>
          engine.planFieldCherryPick({
            baseFilePath: basePath,
            targetFilePath: targetPath,
            sourceFilePath: sourcePath,
            selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' }],
            privateStagingDir: path.join(os.homedir(), 'Library', 'Caches', 'bp-merge-refuse'),
          }),
        /Library\/Caches/,
      );

      // Multi-sheet .xlsx halts at needs_identification
      const entries = readZipBuffer(fs.readFileSync(sourcePath));
      const wbXml = entries.get('xl/workbook.xml')!.toString('utf8');
      entries.set(
        'xl/workbook.xml',
        Buffer.from(
          wbXml.replace(
            '</sheets>',
            '<sheet name="HiddenExtra" sheetId="2" r:id="rId9"/></sheets>',
          ),
          'utf8',
        ),
      );
      fs.writeFileSync(
        sourcePath,
        buildZipBuffer(Array.from(entries.entries()).map(([name, data]) => ({ name, data }))),
      );
      const multiSheetPlan = engine.planFieldCherryPick({
        baseFilePath: basePath,
        targetFilePath: targetPath,
        sourceFilePath: sourcePath,
        selectedCells: [{ visitId: 'V17', companyId: 'company-a', field: 'walkingSegment' }],
        baseMapping: DEFAULT_VISIT_TEMPLATE_V1,
        targetMapping: DEFAULT_VISIT_TEMPLATE_V1,
        sourceMapping: DEFAULT_VISIT_TEMPLATE_V1,
        privateStagingDir: stagingDir,
      });
      assert.equal(multiSheetPlan.status, 'needs_identification');
      assert.ok(multiSheetPlan.hazards?.includes('multiple_worksheets'));
    });
  });
});
