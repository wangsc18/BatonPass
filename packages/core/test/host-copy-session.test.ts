import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { HandoffManifestItem, HumanDecisionRecord } from '@batonpass/protocol';
import {
  buildHandoffManifest,
  DEFAULT_HOST_COPY_SCOPE_SUMMARY,
  HostCopySessionError,
  HostCopySessionManager,
  UNPARSED_FILE_CHANGE_SUMMARY,
} from '../src/host-copy-session.js';
import { HumanDecisionStore } from '../src/human-decisions.js';
import { DurableOperationLog } from '../src/operation-log.js';
import {
  buildZipBuffer,
  DEFAULT_VISIT_TEMPLATE_V1,
  parseTemplateWorkbook,
  readZipBuffer,
  writeTemplateWorkbook,
} from '../src/spreadsheet-template.js';

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function withTempWorkspace(
  fn: (ctx: {
    tmpRoot: string;
    sharedDir: string;
    privateDir: string;
    logDir: string;
    decisionsPath: string;
    sharedWorkbookPath: string;
  }) => Promise<void> | void,
): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.bp-m1-host-copy-'));
  const sharedDir = path.join(tmpRoot, 'shared');
  const privateDir = path.join(tmpRoot, 'private-host-copies');
  const logDir = path.join(tmpRoot, 'op-log');
  const decisionsPath = path.join(tmpRoot, 'state', 'human-decisions.json');
  fs.mkdirSync(sharedDir, { recursive: true });
  const sharedWorkbookPath = path.join(sharedDir, '路线.xlsx');

  writeTemplateWorkbook(sharedWorkbookPath, {
    sheetName: '拜访路线',
    headers: ['visitId', 'companyId', 'companyName', 'arrivalTime', 'walkingSegment', 'notes'],
    mapping: DEFAULT_VISIT_TEMPLATE_V1,
    rows: [
      {
        visitId: 'V17',
        companyId: 'company-a',
        companyName: '星辰制造',
        arrivalTime: '09:00',
        walkingSegment: '正门 8 分钟',
        notes: '前台登记',
      },
      {
        visitId: 'V18',
        companyId: 'company-b',
        companyName: '远航物流',
        arrivalTime: '11:00',
        walkingSegment: '东门 5 分钟',
        notes: '提前预约',
      },
    ],
  });

  return Promise.resolve()
    .then(() =>
      fn({
        tmpRoot,
        sharedDir,
        privateDir,
        logDir,
        decisionsPath,
        sharedWorkbookPath,
      }),
    )
    .finally(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });
}

describe('M1: HostCopySessionManager & Product Handoff Manifest', () => {
  it('strictly refuses ~/Library/Caches and any Library/Caches path for private host copies', async () => {
    const homeCachesTarget = path.join(os.homedir(), 'Library', 'Caches', 'batonpass-test-refuse');
    assert.throws(
      () => new HostCopySessionManager({ baseDir: homeCachesTarget }),
      (err: unknown) =>
        err instanceof HostCopySessionError && err.code === 'UNSAFE_STORAGE_PATH',
    );

    const syntheticCaches = path.join(process.cwd(), '.tmp-test', 'Library', 'Caches', 'host-copies');
    assert.throws(
      () => new HostCopySessionManager({ baseDir: syntheticCaches }),
      (err: unknown) =>
        err instanceof HostCopySessionError && err.code === 'UNSAFE_STORAGE_PATH',
    );
  });

  it('creates 0o700/0o600 private copy, diffs by (visitId, companyId) even after row swap, supports opt-in demo trial copy, and commits via DurableOperationLog + HumanDecisionStore', async () => {
    await withTempWorkspace(
      ({ privateDir, logDir, decisionsPath, sharedWorkbookPath }) => {
        let clock = 1_760_100_000_000;
        const manager = new HostCopySessionManager({
          baseDir: privateDir,
          now: () => (clock += 1_000),
        });
        const opLog = new DurableOperationLog({ logDir, now: () => (clock += 1_000) });
        const decisionStore = new HumanDecisionStore({
          storePath: decisionsPath,
          now: () => (clock += 1_000),
        });

        const session = manager.createEditableCopy({
          taskId: 'task_visit_001',
          branchId: 'main',
          sourceFilePath: sharedWorkbookPath,
          targetLabel: '第一站',
        });

        assert.equal(session.scopeSummary, DEFAULT_HOST_COPY_SCOPE_SUMMARY);
        assert.equal(session.status, 'active');
        assert.equal(session.baselineDigest, sha256File(sharedWorkbookPath));
        assert.equal(fs.lstatSync(privateDir).mode & 0o777, 0o700);
        assert.equal(fs.lstatSync(session.privateCopyPath).mode & 0o777, 0o600);
        assert.equal(fs.lstatSync(manager.storePath).mode & 0o777, 0o600);

        // Unchanged preview
        const unchangedPreview = manager.previewHandbackDiff(session.sessionId, {
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
        });
        assert.equal(unchangedPreview.hasChanges, false);
        assert.equal(unchangedPreview.parseStatus, 'unchanged');
        assert.deepEqual(unchangedPreview.diffs, []);

        // Human edits private copy: changes V17/company-a arrivalTime to 09:30 AND swaps row order
        writeTemplateWorkbook(session.privateCopyPath, {
          sheetName: '拜访路线',
          headers: ['visitId', 'companyId', 'companyName', 'arrivalTime', 'walkingSegment', 'notes'],
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
          rows: [
            {
              visitId: 'V18',
              companyId: 'company-b',
              companyName: '远航物流',
              arrivalTime: '11:00',
              walkingSegment: '东门 5 分钟',
              notes: '提前预约',
            },
            {
              visitId: 'V17',
              companyId: 'company-a',
              companyName: '星辰制造',
              arrivalTime: '09:30',
              walkingSegment: '正门 8 分钟',
              notes: '前台登记',
            },
          ],
        });

        // Shared file is still untouched while user edits host-private copy
        const sharedBefore = parseTemplateWorkbook(sharedWorkbookPath, {
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
        });
        assert.equal(sharedBefore.status, 'ok');
        assert.equal(
          sharedBefore.rows.find((r) => r.visitId === 'V17')?.fields.arrivalTime,
          '09:00',
        );

        // Optional collapsed-by-default "在副本试一次" creates an isolated trial copy, never broadens scope
        const demoTrial = manager.createDemoTrialCopy(session.sessionId);
        assert.equal(demoTrial.autoPromoted, false);
        assert.equal(demoTrial.scopeSummary, '仅这次拜访');
        assert.equal(fs.existsSync(demoTrial.demoTrialCopyPath), true);
        assert.equal(sha256File(demoTrial.demoTrialCopyPath), sha256File(session.privateCopyPath));
        assert.equal(sha256File(sharedWorkbookPath), session.baselineDigest);

        // Preview diff produces exact M1 human summary and single field diff despite row swap
        const preview = manager.previewHandbackDiff(session.sessionId, {
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
        });
        assert.equal(preview.hasChanges, true);
        assert.equal(preview.parseStatus, 'ok');
        assert.equal(preview.humanSummary, '第一站已改成 09:30，仅这次拜访');
        assert.equal(preview.diffs.length, 1);
        assert.deepEqual(preview.diffs[0], {
          visitId: 'V17',
          companyId: 'company-a',
          field: 'arrivalTime',
          headerLabel: 'arrivalTime',
          beforeValue: '09:00',
          afterValue: '09:30',
        });

        // Commit handback through real DurableOperationLog + HumanDecisionStore
        const commitRes = manager.commitHandback(session.sessionId, {
          operationLog: opLog,
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
          expectedGrantGeneration: 3,
          expectedWorkspaceRevision: 7,
          verifyGrantValid: (gen) => gen === 3,
          reason: '客户要求第一站延后半小时',
          recordHumanDecision: (payload) => decisionStore.recordDecision(payload),
        });

        assert.equal(commitRes.status, 'committed');
        assert.equal(commitRes.readbackVerified, true);
        assert.equal(commitRes.humanSummary, '第一站已改成 09:30，仅这次拜访');
        assert.equal(commitRes.decisionPayload.provenance, 'human_verified');
        assert.equal(commitRes.decisionPayload.status, 'confirmed');
        assert.equal(commitRes.decisionPayload.scope, 'this_task');
        assert.equal(commitRes.decisionPayload.taskId, 'task_visit_001');
        assert.equal(commitRes.decisionPayload.objectId, 'V17:company-a');
        assert.equal(commitRes.decisionPayload.reason, '客户要求第一站延后半小时');

        // Verify shared file on disk was updated & matches read-back
        const sharedAfter = parseTemplateWorkbook(sharedWorkbookPath, {
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
        });
        assert.equal(sharedAfter.status, 'ok');
        assert.equal(
          sharedAfter.rows.find((r) => r.visitId === 'V17')?.fields.arrivalTime,
          '09:30',
        );
        assert.equal(
          sharedAfter.rows.find((r) => r.visitId === 'V18')?.fields.arrivalTime,
          '11:00',
        );

        // Verify DurableOperationLog reached reconciled with both views backfilled
        const tx = opLog.getIntent(commitRes.txId);
        assert.ok(tx);
        assert.equal(tx.status, 'reconciled');
        assert.deepEqual(tx.backfilledViews.sort(), ['host_copy_session', 'human_decisions']);

        // Verify HumanDecisionStore grouped query puts confirmed decision strictly in verifiedConfirmed
        const grouped = decisionStore.getGroupedForContext({
          branchId: 'main',
          taskId: 'task_visit_001',
        });
        assert.equal(grouped.verifiedConfirmed.length, 1);
        assert.equal(grouped.observedOnly.length, 0);
        assert.equal(grouped.attentionRequired.length, 0);
        assert.equal(grouped.verifiedConfirmed[0]?.objectId, 'V17:company-a');
        assert.equal(grouped.verifiedConfirmed[0]?.taskId, 'task_visit_001');

        // Manager restart reloads committed session cleanly; re-committing is a safe no_op
        const reloaded = new HostCopySessionManager({ baseDir: privateDir });
        const loadedSession = reloaded.getSession(session.sessionId);
        assert.ok(loadedSession);
        assert.equal(loadedSession.status, 'committed');
        assert.equal(loadedSession.committedTxId, commitRes.txId);

        const repeat = reloaded.commitHandback(session.sessionId, {
          operationLog: opLog,
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
        });
        assert.equal(repeat.status, 'no_op');
      },
    );
  });

  it('honestly reports "看见文件变化，未找到表格记录" for unparseable or non-tabular changes without guessing', async () => {
    await withTempWorkspace(({ privateDir, sharedWorkbookPath }) => {
      const manager = new HostCopySessionManager({ baseDir: privateDir });

      // Case 1: Private copy becomes unparseable (contains a formula hazard)
      const s1 = manager.createEditableCopy({
        branchId: 'main',
        sourceFilePath: sharedWorkbookPath,
        targetLabel: '第一站',
      });
      const zipEntries = readZipBuffer(fs.readFileSync(s1.privateCopyPath));
      const sheetXml = zipEntries.get('xl/worksheets/sheet1.xml')!.toString('utf8');
      const withFormula = sheetXml.replace(
        '</sheetData>',
        '<row r="4"><c r="A4"><f>1+1</f><v>2</v></c></row></sheetData>',
      );
      zipEntries.set('xl/worksheets/sheet1.xml', Buffer.from(withFormula, 'utf8'));
      fs.writeFileSync(
        s1.privateCopyPath,
        buildZipBuffer(Array.from(zipEntries.entries()).map(([name, data]) => ({ name, data }))),
      );

      const p1 = manager.previewHandbackDiff(s1.sessionId, {
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
      });
      assert.equal(p1.hasChanges, true);
      assert.equal(p1.parseStatus, 'unparsed_file_change');
      assert.equal(p1.humanSummary, UNPARSED_FILE_CHANGE_SUMMARY);
      assert.deepEqual(p1.diffs, []);
      assert.ok(p1.hazards?.includes('formula_detected'));

      // Case 2: Private copy changes non-tabular metadata (sheet name changed, all cell values identical)
      const s2 = manager.createEditableCopy({
        branchId: 'main',
        sourceFilePath: sharedWorkbookPath,
        targetLabel: '第一站',
      });
      writeTemplateWorkbook(s2.privateCopyPath, {
        sheetName: '拜访路线-重新保存',
        headers: ['visitId', 'companyId', 'companyName', 'arrivalTime', 'walkingSegment', 'notes'],
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
        rows: [
          {
            visitId: 'V17',
            companyId: 'company-a',
            companyName: '星辰制造',
            arrivalTime: '09:00',
            walkingSegment: '正门 8 分钟',
            notes: '前台登记',
          },
          {
            visitId: 'V18',
            companyId: 'company-b',
            companyName: '远航物流',
            arrivalTime: '11:00',
            walkingSegment: '东门 5 分钟',
            notes: '提前预约',
          },
        ],
      });
      const p2 = manager.previewHandbackDiff(s2.sessionId, {
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
      });
      assert.equal(p2.hasChanges, true);
      assert.equal(p2.parseStatus, 'non_table_change');
      assert.equal(p2.humanSummary, UNPARSED_FILE_CHANGE_SUMMARY);
      assert.deepEqual(p2.diffs, []);
    });
  });

  it('locks conflict and preserves both copies when shared source file is modified concurrently (before intent OR right before publish)', async () => {
    await withTempWorkspace(({ privateDir, logDir, sharedWorkbookPath }) => {
      const manager = new HostCopySessionManager({ baseDir: privateDir });
      const opLog = new DurableOperationLog({ logDir });

      // Scenario A: Concurrent edit by Guest/Agent happens while human is editing private copy
      const sA = manager.createEditableCopy({
        branchId: 'main',
        sourceFilePath: sharedWorkbookPath,
        targetLabel: '第一站',
      });

      // Human edits V17 -> 09:30 in private copy
      writeTemplateWorkbook(sA.privateCopyPath, {
        sheetName: '拜访路线',
        headers: ['visitId', 'companyId', 'companyName', 'arrivalTime', 'walkingSegment', 'notes'],
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
        rows: [
          {
            visitId: 'V17',
            companyId: 'company-a',
            companyName: '星辰制造',
            arrivalTime: '09:30',
            walkingSegment: '正门 8 分钟',
            notes: '前台登记',
          },
          {
            visitId: 'V18',
            companyId: 'company-b',
            companyName: '远航物流',
            arrivalTime: '11:00',
            walkingSegment: '东门 5 分钟',
            notes: '提前预约',
          },
        ],
      });

      // Concurrently, Guest updates V18 in the shared file
      writeTemplateWorkbook(sharedWorkbookPath, {
        sheetName: '拜访路线',
        headers: ['visitId', 'companyId', 'companyName', 'arrivalTime', 'walkingSegment', 'notes'],
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
        rows: [
          {
            visitId: 'V17',
            companyId: 'company-a',
            companyName: '星辰制造',
            arrivalTime: '09:00',
            walkingSegment: '正门 8 分钟',
            notes: '前台登记',
          },
          {
            visitId: 'V18',
            companyId: 'company-b',
            companyName: '远航物流',
            arrivalTime: '11:00',
            walkingSegment: '东门 5 分钟',
            notes: '终端助手新整理的二站备注',
          },
        ],
      });
      const sharedDigestAfterGuestEdit = sha256File(sharedWorkbookPath);

      const resA = manager.commitHandback(sA.sessionId, {
        operationLog: opLog,
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
      });
      assert.equal(resA.status, 'conflict_locked');
      assert.equal(resA.session.status, 'conflict_locked');
      // Shared file MUST NOT be overwritten
      assert.equal(sha256File(sharedWorkbookPath), sharedDigestAfterGuestEdit);
      // Both private copy and snapshot of conflicting shared file exist
      assert.equal(fs.existsSync(resA.privateCopyPath), true);
      assert.equal(fs.existsSync(resA.conflictSharedSnapshotPath), true);
      assert.equal(sha256File(resA.conflictSharedSnapshotPath), sharedDigestAfterGuestEdit);

      // Scenario B: Concurrent edit sneaks in right before atomic rename (pre-publish recheck catches it)
      const sB = manager.createEditableCopy({
        branchId: 'main',
        sourceFilePath: sharedWorkbookPath,
        targetLabel: '第一站',
      });
      writeTemplateWorkbook(sB.privateCopyPath, {
        sheetName: '拜访路线',
        headers: ['visitId', 'companyId', 'companyName', 'arrivalTime', 'walkingSegment', 'notes'],
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
        rows: [
          {
            visitId: 'V17',
            companyId: 'company-a',
            companyName: '星辰制造',
            arrivalTime: '09:45',
            walkingSegment: '正门 8 分钟',
            notes: '前台登记',
          },
          {
            visitId: 'V18',
            companyId: 'company-b',
            companyName: '远航物流',
            arrivalTime: '11:00',
            walkingSegment: '东门 5 分钟',
            notes: '终端助手新整理的二站备注',
          },
        ],
      });

      let raceWrittenDigest = '';
      const resB = manager.commitHandback(sB.sessionId, {
        txId: 'tx_race_recheck',
        operationLog: opLog,
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
        beforePrePublishRecheck: () => {
          writeTemplateWorkbook(sharedWorkbookPath, {
            sheetName: '拜访路线',
            headers: ['visitId', 'companyId', 'companyName', 'arrivalTime', 'walkingSegment', 'notes'],
            mapping: DEFAULT_VISIT_TEMPLATE_V1,
            rows: [
              {
                visitId: 'V17',
                companyId: 'company-a',
                companyName: '星辰制造',
                arrivalTime: '09:00',
                walkingSegment: '正门 8 分钟',
                notes: '并发抢写',
              },
              {
                visitId: 'V18',
                companyId: 'company-b',
                companyName: '远航物流',
                arrivalTime: '11:00',
                walkingSegment: '东门 5 分钟',
                notes: '终端助手新整理的二站备注',
              },
            ],
          });
          raceWrittenDigest = sha256File(sharedWorkbookPath);
        },
      });
      assert.equal(resB.status, 'conflict_locked');
      assert.equal(sha256File(sharedWorkbookPath), raceWrittenDigest);
      assert.equal(opLog.getIntent('tx_race_recheck')?.status, 'cancelled');

      // Scenario C: Grant invalidated during pre-publish recheck -> cancelled and throws GRANT_INVALID
      const sC = manager.createEditableCopy({
        branchId: 'main',
        sourceFilePath: sharedWorkbookPath,
        targetLabel: '第一站',
      });
      writeTemplateWorkbook(sC.privateCopyPath, {
        sheetName: '拜访路线',
        headers: ['visitId', 'companyId', 'companyName', 'arrivalTime', 'walkingSegment', 'notes'],
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
        rows: [
          {
            visitId: 'V17',
            companyId: 'company-a',
            companyName: '星辰制造',
            arrivalTime: '10:00',
            walkingSegment: '正门 8 分钟',
            notes: '并发抢写',
          },
          {
            visitId: 'V18',
            companyId: 'company-b',
            companyName: '远航物流',
            arrivalTime: '11:00',
            walkingSegment: '东门 5 分钟',
            notes: '终端助手新整理的二站备注',
          },
        ],
      });
      let grantChecks = 0;
      assert.throws(
        () =>
          manager.commitHandback(sC.sessionId, {
            txId: 'tx_grant_revoked',
            operationLog: opLog,
            mapping: DEFAULT_VISIT_TEMPLATE_V1,
            expectedGrantGeneration: 5,
            verifyGrantValid: () => {
              grantChecks += 1;
              return grantChecks === 1
                ? { valid: true }
                : { valid: false, reason: 'grant revoked mid-commit' };
            },
          }),
        (err: unknown) => err instanceof HostCopySessionError && err.code === 'GRANT_INVALID',
      );
      assert.equal(opLog.getIntent('tx_grant_revoked')?.status, 'cancelled');
      assert.equal(sha256File(sharedWorkbookPath), raceWrittenDigest);
    });
  });

  it('recovers deterministically across double restarts after crash injection in commitHandback', async () => {
    await withTempWorkspace(async ({ privateDir, logDir, decisionsPath, sharedWorkbookPath }) => {
      const manager = new HostCopySessionManager({ baseDir: privateDir });
      const opLog = new DurableOperationLog({ logDir });
      const decisionStore = new HumanDecisionStore({ storePath: decisionsPath });

      const session = manager.createEditableCopy({
        taskId: 'task_crash_m1',
        branchId: 'main',
        sourceFilePath: sharedWorkbookPath,
        targetLabel: '第一站',
      });
      writeTemplateWorkbook(session.privateCopyPath, {
        sheetName: '拜访路线',
        headers: ['visitId', 'companyId', 'companyName', 'arrivalTime', 'walkingSegment', 'notes'],
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
        rows: [
          {
            visitId: 'V17',
            companyId: 'company-a',
            companyName: '星辰制造',
            arrivalTime: '09:30',
            walkingSegment: '正门 8 分钟',
            notes: '前台登记',
          },
          {
            visitId: 'V18',
            companyId: 'company-b',
            companyName: '远航物流',
            arrivalTime: '11:00',
            walkingSegment: '东门 5 分钟',
            notes: '提前预约',
          },
        ],
      });

      // Crash after publish, BEFORE recording decision into HumanDecisionStore!
      assert.throws(
        () =>
          manager.commitHandback(session.sessionId, {
            txId: 'tx_m1_crash_before_decision',
            operationLog: opLog,
            mapping: DEFAULT_VISIT_TEMPLATE_V1,
            recordHumanDecision: (payload) => decisionStore.recordDecision(payload),
            crashHook: (stage) => {
              if (stage === 'after_publish_before_decision') {
                throw new Error('SIMULATED_CRASH_BEFORE_DECISION');
              }
            },
          }),
        /SIMULATED_CRASH_BEFORE_DECISION/,
      );

      // Shared file WAS published, decision store is still empty, tx is in 'published'
      assert.equal(decisionStore.listDecisions().length, 0);
      assert.equal(opLog.getIntent('tx_m1_crash_before_decision')?.status, 'published');

      // Restart #1 + #2: reconcileOnStartup backfills decision once and reaches identical state
      const runReconcile = async () => {
        const restartedLog = new DurableOperationLog({ logDir });
        const restartedDecisions = new HumanDecisionStore({ storePath: decisionsPath });
        const report = await restartedLog.reconcileOnStartup({
          verifyIntent: (intent) => {
            const observedTargetDigest = sha256File(intent.targetRef);
            const alreadyHasDecision = restartedDecisions
              .listDecisions()
              .some((d) => d.decisionId === intent.decisionRef);
            return {
              observedTargetDigest,
              alreadyBackfilledViews: alreadyHasDecision ? ['human_decisions'] : [],
            };
          },
          backfillView: (intent, view) => {
            if (view === 'human_decisions' && intent.decisionRef) {
              const exists = restartedDecisions
                .listDecisions()
                .some((d) => d.decisionId === intent.decisionRef);
              if (!exists) {
                restartedDecisions.recordDecision({
                  decisionId: intent.decisionRef,
                  source: 'human_edit',
                  provenance: 'human_verified',
                  status: 'confirmed',
                  scope: 'this_task',
                  taskId: 'task_crash_m1',
                  objectId: 'V17:company-a',
                  branchId: 'main',
                  summary: '第一站已改成 09:30，仅这次拜访',
                  reason: '启动核对幂等回填',
                });
              }
            }
          },
        });
        return { restartedLog, restartedDecisions, report };
      };

      const r1 = await runReconcile();
      assert.equal(r1.report.entries.length, 1);
      assert.equal(r1.report.entries[0]?.outcome, 'reconciled_backfilled');
      assert.equal(r1.restartedDecisions.listDecisions().length, 1);
      assert.equal(r1.restartedLog.getIntent('tx_m1_crash_before_decision')?.status, 'reconciled');

      const r2 = await runReconcile();
      assert.equal(r2.report.entries.length, 1);
      assert.equal(r2.report.entries[0]?.outcome, 'already_settled');
      assert.equal(r2.report.lockedTargets.length, 0);
      assert.equal(r2.restartedDecisions.listDecisions().length, 1);
      assert.equal(r2.restartedLog.getIntent('tx_m1_crash_before_decision')?.status, 'reconciled');
    });
  });

  it('builds honest M1 HandoffManifest separating allowed/delivered/not_delivered/unknown, verified vs observed vs attention, and marking harnessIdentityStatus as unverified', () => {
    const now = 1_760_200_000_000;
    const decisions: HumanDecisionRecord[] = [
      {
        decisionId: 'dec_verified_1',
        source: 'human_edit',
        provenance: 'human_verified',
        status: 'confirmed',
        scope: 'this_task',
        taskId: 'task_visit_001',
        objectId: 'V17:company-a',
        branchId: 'main',
        summary: '第一站已改成 09:30，仅这次拜访',
        reason: '客户确认延后',
        createdAt: now - 10_000,
        updatedAt: now - 10_000,
      },
      {
        decisionId: 'dec_observed_1',
        source: 'human_edit',
        provenance: 'system_observed',
        status: 'observed',
        scope: 'this_branch',
        branchId: 'main',
        summary: '看见页面滚动与批注草稿变化',
        createdAt: now - 8_000,
        updatedAt: now - 8_000,
      },
      {
        decisionId: 'dec_conflict_1',
        source: 'human_ask',
        provenance: 'human_verified',
        status: 'conflict',
        scope: 'this_task',
        branchId: 'main',
        summary: '报价折扣上限存在冲突',
        createdAt: now - 6_000,
        updatedAt: now - 6_000,
      },
      {
        decisionId: 'dec_expired_1',
        source: 'human_pin',
        provenance: 'human_verified',
        status: 'confirmed',
        scope: 'this_task',
        branchId: 'main',
        summary: '昨日临时停车说明',
        expiresAt: now - 1_000,
        createdAt: now - 50_000,
        updatedAt: now - 50_000,
      },
      {
        decisionId: 'dec_retracted_1',
        source: 'human_pin',
        provenance: 'human_verified',
        status: 'retracted',
        scope: 'this_task',
        branchId: 'main',
        summary: '已撤回的旧要求',
        createdAt: now - 20_000,
        updatedAt: now - 5_000,
      },
    ];

    const items: HandoffManifestItem[] = [
      {
        itemId: 'i1',
        label: '共享目录 / 路线.xlsx',
        kind: 'file',
        state: 'allowed',
        versionRef: 'sha256:aaa111',
      },
      {
        itemId: 'i2',
        label: '已确认决定：第一站 09:30',
        kind: 'decision',
        state: 'delivered',
        versionRef: 'dec_verified_1',
      },
      {
        itemId: 'i3',
        label: '旧助手终端私有缓冲日志',
        kind: 'context',
        state: 'not_delivered',
        reason: '未进入共享交接包',
      },
      {
        itemId: 'i4',
        label: '访客入口现场截图',
        kind: 'artifact',
        state: 'unknown',
        reason: '仅共享目录可见，无法核实新伙伴是否已读',
      },
    ];

    const manifest = buildHandoffManifest({
      taskId: 'task_visit_001',
      batonId: 'baton_001',
      branchId: 'main',
      fromHarness: 'claude-code',
      toHarness: 'codex-cli',
      items,
      decisions,
      now,
    });

    assert.equal(manifest.version, 1);
    assert.equal(manifest.harnessIdentityStatus, 'unverified');
    assert.deepEqual(
      manifest.items.map((i) => i.state),
      ['allowed', 'delivered', 'not_delivered', 'unknown'],
    );

    // Strictly separated decision groups
    assert.equal(manifest.verifiedDecisions.length, 1);
    assert.ok(manifest.verifiedDecisions[0]!.includes('第一站已改成 09:30'));

    assert.equal(manifest.observedEdits.length, 1);
    assert.ok(manifest.observedEdits[0]!.includes('看见页面滚动与批注草稿变化'));

    assert.equal(manifest.attentionItems.length, 2);
    assert.ok(manifest.attentionItems.some((s) => s.includes('报价折扣上限存在冲突')));
    assert.ok(manifest.attentionItems.some((s) => s.includes('昨日临时停车说明') && s.includes('已过期')));

    // Retracted must NOT appear anywhere
    const allText = [
      ...manifest.verifiedDecisions,
      ...manifest.observedEdits,
      ...manifest.attentionItems,
      ...manifest.gaps,
    ].join('\n');
    assert.equal(allText.includes('已撤回的旧要求'), false);

    // Gaps must surface both not_delivered and unknown items BEFORE incoming harness acts
    assert.ok(manifest.gaps.some((g) => g.includes('[未送达]') && g.includes('旧助手终端私有缓冲日志')));
    assert.ok(manifest.gaps.some((g) => g.includes('[状态未知]') && g.includes('访客入口现场截图')));
  });
});
