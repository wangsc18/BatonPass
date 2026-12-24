/**
 * Wave 2 (#354): App-Layer Startup Crash Recovery Integration Tests (`CollabLandingService`).
 *
 * Verifies end-to-end crash injection & double-restart idempotent reconciliation through
 * `CollabLandingService` + real `.xlsx` workbooks + `DurableOperationLog` + `HumanDecisionStore`
 * + `HostCopySessionManager` + `FieldMergeEngine` + `DeliveryStagingManager`
 * + real `127.0.0.1` `LoopbackTestSmtpServer` / `LoopbackDemoErpServer`:
 *
 * - Breakpoint (a): Crash AFTER intent persisted, BEFORE file side effect (M1 handback & M2 field merge)
 * - Breakpoint (b): Crash AFTER file/version published, BEFORE decision persisted (M1 handback & M2 field merge)
 * - Breakpoint (c): Crash AFTER outbound delivery intent persisted, BEFORE receipt (ERP commit_then_timeout & pre-network crash)
 * - Concurrent human edit during crash -> NO blind rollback, `getState().lockedTargets` exposes lock,
 *   refuses new M1/M2 writes until explicit human `unlock_target`
 * - Guardrail 1 persistence failure inside `CollabLandingService` -> fail-closed, zero file/network side effects
 * - Every breakpoint verified for strict double-restart idempotency (zero duplicate writes/decisions/resends).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type {
  DeliveryItemRecord,
  HostCopySessionRecord,
  OperationReconcileReport,
} from '@batonpass/protocol';
import {
  computeFileSha256,
  createLoopbackErpVerificationClient,
  DEFAULT_VISIT_TEMPLATE_V1,
  parseTemplateWorkbook,
  writeTemplateWorkbook,
  type CommitFieldCherryPickResult,
  type CommitHandbackResult,
  type FieldMergePlan,
} from '@batonpass/core';
import { CollabLandingService } from '../src/main/collab-landing-service.js';

const V1_HEADERS = Object.keys(DEFAULT_VISIT_TEMPLATE_V1.canonicalToHeader);

interface VisitRowData {
  visitId: string;
  companyId: string;
  companyName: string;
  arrivalTime: string;
  walkingSegment: string;
  address: string;
  notes: string;
  quoteAmount: string;
  quoteQuarter: string;
}

function makeDefaultRows(): VisitRowData[] {
  return [
    {
      visitId: 'V17',
      companyId: 'CO_A',
      companyName: '星辰精密',
      arrivalTime: '09:00',
      walkingSegment: '正门 8 分钟',
      address: '创新路 100 号 A 栋',
      notes: '前台登记',
      quoteAmount: '120000',
      quoteQuarter: '2026-Q4',
    },
    {
      visitId: 'V18',
      companyId: 'CO_B',
      companyName: '海岳机电',
      arrivalTime: '11:00',
      walkingSegment: '南门 5 分钟',
      address: '创新路 100 号 B 栋',
      notes: '带样品册',
      quoteAmount: '86000',
      quoteQuarter: '2026-Q4',
    },
  ];
}

function writeVisitWorkbook(filePath: string, rows: VisitRowData[]): string {
  const res = writeTemplateWorkbook(filePath, {
    sheetName: 'Visits',
    headers: V1_HEADERS,
    rows: rows.map((r) => ({ ...r })),
    mapping: DEFAULT_VISIT_TEMPLATE_V1,
  });
  return res.fileSha256;
}

function readCell(filePath: string, visitId: string, companyId: string, field: string): string {
  const parsed = parseTemplateWorkbook(filePath, { mapping: DEFAULT_VISIT_TEMPLATE_V1 });
  assert.equal(parsed.status, 'ok', `Expected clean workbook at ${filePath}`);
  const row = parsed.rows.find((r) => r.visitId === visitId && r.companyId === companyId);
  assert.ok(row, `Row (${visitId}, ${companyId}) missing from ${filePath}`);
  return row.fields[field] ?? '';
}

function getLoopbackErpStats(
  baseUrl: string,
): Promise<{ totalWriteAttempts: number; committedCount: number }> {
  const url = new URL('/api/stats', baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port: Number(url.port),
        path: url.pathname,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              totalWriteAttempts: number;
              committedCount: number;
            };
            resolve(parsed);
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
  });
}

async function withTempCollabEnv(
  fn: (ctx: { tmpRoot: string; stateDir: string; sharedDir: string }) => Promise<void>,
): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-w2-crash-'));
  const stateDir = path.join(tmpRoot, 'state');
  const sharedDir = path.join(tmpRoot, 'shared');
  fs.mkdirSync(sharedDir, { recursive: true });
  try {
    await fn({ tmpRoot, stateDir, sharedDir });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

describe('Wave 2: CollabLandingService Startup Crash Recovery & Double-Restart Idempotency', () => {
  it('Breakpoint (a): crash AFTER intent saved and BEFORE side effect (M1 handback & M2 merge) cancels cleanly and is byte-identical across 2 restarts', async () => {
    await withTempCollabEnv(async ({ stateDir, sharedDir }) => {
      const routeFile = path.join(sharedDir, 'route.xlsx');
      const baseFile = path.join(sharedDir, 'route-base.xlsx');
      const candFile = path.join(sharedDir, 'route-cand-b.xlsx');

      const initialRows = makeDefaultRows();
      const origDigest = writeVisitWorkbook(routeFile, initialRows);
      writeVisitWorkbook(baseFile, initialRows);
      const candRows = makeDefaultRows();
      candRows[0]!.walkingSegment = '楼后 3 分钟';
      writeVisitWorkbook(candFile, candRows);

      // 1. M1 Handback crashes right after `recordIntent` (`after_intent_saved`), BEFORE writing route.xlsx
      const svc1 = new CollabLandingService({
        stateDir,
        extraAuthorizedDirs: [sharedDir],
      });
      try {
        await svc1.waitForStartupReconcile();

        const created = await svc1.handleInvoke({
          action: 'm1_create_host_copy',
          sourceFilePath: routeFile,
          targetLabel: '第一站',
          scopeSummary: '仅这次拜访',
          taskId: 'task-crash-a',
        });
        assert.equal(created.ok, true);
        const session = created.session as HostCopySessionRecord;

        // Edit private copy: V17 arrivalTime 09:00 -> 09:30
        const editedRows = makeDefaultRows();
        editedRows[0]!.arrivalTime = '09:30';
        writeVisitWorkbook(session.privateCopyPath, editedRows);

        const commitRes = await svc1.handleInvoke({
          action: 'm1_commit_handback',
          sessionId: session.sessionId,
          txId: 'tx_app_bp_a_m1',
          crashHook: (stage: string) => {
            if (stage === 'after_intent_saved') {
              throw new Error('SIMULATED_CRASH_M1_AFTER_INTENT');
            }
          },
        });
        assert.equal(commitRes.ok, false);
        assert.match(String(commitRes.error), /SIMULATED_CRASH_M1_AFTER_INTENT/);

        // Target file untouched; intent persisted as intent_saved; 0 decisions written
        assert.equal(computeFileSha256(routeFile), origDigest);
        assert.equal(readCell(routeFile, 'V17', 'CO_A', 'arrivalTime'), '09:00');
        assert.equal(svc1.operationLog.getIntent('tx_app_bp_a_m1')?.status, 'intent_saved');
        assert.equal(svc1.humanDecisionStore.listDecisions().length, 0);
      } finally {
        await svc1.dispose();
      }

      // 2. Restart #1: auto-reconciles unsettled intent -> cancelled_not_executed
      const svc2 = new CollabLandingService({
        stateDir,
        extraAuthorizedDirs: [sharedDir],
      });
      let opLogBytesAfterR1 = '';
      let intentsAfterR1: unknown;
      let rep1: OperationReconcileReport;
      try {
        rep1 = await svc2.waitForStartupReconcile();
        const entry = rep1.entries.find((e) => e.txId === 'tx_app_bp_a_m1');
        assert.ok(entry);
        assert.equal(entry.outcome, 'cancelled_not_executed');
        assert.equal(rep1.requiresHumanReview, false);
        assert.deepEqual(rep1.lockedTargets, []);
        assert.deepEqual(svc2.getState().lockedTargets, []);
        assert.equal(svc2.operationLog.getIntent('tx_app_bp_a_m1')?.status, 'cancelled');
        assert.equal(computeFileSha256(routeFile), origDigest);
        assert.equal(svc2.humanDecisionStore.listDecisions().length, 0);

        opLogBytesAfterR1 = fs.readFileSync(svc2.operationLog.getStorePath(), 'utf8');
        intentsAfterR1 = svc2.operationLog.listIntents();
      } finally {
        await svc2.dispose();
      }

      // 3. Restart #2: strictly idempotent, ZERO disk writes, byte-identical operation-log.json
      let restart2Writes = 0;
      const svc3 = new CollabLandingService({
        stateDir,
        extraAuthorizedDirs: [sharedDir],
        operationLogFaultHooks: {
          afterPersist: () => {
            restart2Writes += 1;
          },
        },
      });
      try {
        const rep2 = await svc3.waitForStartupReconcile();
        assert.equal(restart2Writes, 0);
        assert.equal(rep2.entries.find((e) => e.txId === 'tx_app_bp_a_m1')?.outcome, 'already_settled');
        assert.deepEqual(rep2.lockedTargets, rep1.lockedTargets);
        assert.equal(rep2.requiresHumanReview, rep1.requiresHumanReview);
        assert.deepEqual(svc3.operationLog.listIntents(), intentsAfterR1);
        assert.equal(fs.readFileSync(svc3.operationLog.getStorePath(), 'utf8'), opLogBytesAfterR1);
        assert.equal(computeFileSha256(routeFile), origDigest);
        assert.equal(svc3.humanDecisionStore.listDecisions().length, 0);

        // Also test M2 field merge crash right after intent saved
        const planRes = await svc3.handleInvoke({
          action: 'm2_plan_field_merge',
          baseFilePath: baseFile,
          targetFilePath: routeFile,
          sourceFilePath: candFile,
          selectedCells: [{ visitId: 'V17', companyId: 'CO_A', field: 'walkingSegment' }],
        });
        assert.equal(planRes.ok, true);
        const plan = planRes.plan as FieldMergePlan;
        const mergeCrash = await svc3.handleInvoke({
          action: 'm2_commit_field_merge',
          mergeId: plan.mergeId,
          crashHook: (stage: string) => {
            if (stage === 'after_intent_saved') {
              throw new Error('SIMULATED_CRASH_M2_AFTER_INTENT');
            }
          },
        });
        assert.equal(mergeCrash.ok, false);
        assert.match(String(mergeCrash.error), /SIMULATED_CRASH_M2_AFTER_INTENT/);
        assert.equal(computeFileSha256(routeFile), origDigest);
      } finally {
        await svc3.dispose();
      }

      // Restart #1 & #2 after M2 crash
      const svc4 = new CollabLandingService({ stateDir, extraAuthorizedDirs: [sharedDir] });
      let intentsAfterM2R1: unknown;
      try {
        const repM2R1 = await svc4.waitForStartupReconcile();
        const m2Entry = repM2R1.entries.find((e) => e.outcome === 'cancelled_not_executed');
        assert.ok(m2Entry, 'Expected M2 intent cancelled_not_executed');
        assert.equal(computeFileSha256(routeFile), origDigest);
        assert.deepEqual(svc4.getState().lockedTargets, []);
        intentsAfterM2R1 = svc4.operationLog.listIntents();
      } finally {
        await svc4.dispose();
      }

      let m2Restart2Writes = 0;
      const svc5 = new CollabLandingService({
        stateDir,
        extraAuthorizedDirs: [sharedDir],
        operationLogFaultHooks: {
          afterPersist: () => {
            m2Restart2Writes += 1;
          },
        },
      });
      try {
        const repM2R2 = await svc5.waitForStartupReconcile();
        assert.equal(m2Restart2Writes, 0);
        assert.equal(repM2R2.entries.every((e) => e.outcome === 'already_settled'), true);
        assert.deepEqual(svc5.operationLog.listIntents(), intentsAfterM2R1);
      } finally {
        await svc5.dispose();
      }
    });
  });

  it('Breakpoint (b): crash AFTER file/version published and BEFORE decision persisted (M2 merge & M1 handback) backfills decision exactly once and is identical across 2 restarts', async () => {
    await withTempCollabEnv(async ({ stateDir, sharedDir }) => {
      const baseFile = path.join(sharedDir, 'base.xlsx');
      const targetFile = path.join(sharedDir, 'main-route.xlsx');
      const sourceFile = path.join(sharedDir, 'route-b-visitor.xlsx');

      // Codex §2.2 scenario: main changed arrivalTime + notes; candidate B changed walkingSegment
      writeVisitWorkbook(baseFile, makeDefaultRows());

      const mainRows = makeDefaultRows();
      mainRows[0]!.arrivalTime = '09:30';
      mainRows[0]!.notes = '带访客证';
      writeVisitWorkbook(targetFile, mainRows);

      const candRows = makeDefaultRows();
      candRows[0]!.walkingSegment = '楼后 3 分钟';
      writeVisitWorkbook(sourceFile, candRows);

      let mergeTxId = '';

      // 1. M2 Field Cherry-Pick publishes new targetFile, marks published, then CRASHES before persisting decision!
      const svc1 = new CollabLandingService({
        stateDir,
        extraAuthorizedDirs: [sharedDir],
      });
      try {
        await svc1.waitForStartupReconcile();
        const planRes = await svc1.handleInvoke({
          action: 'm2_plan_field_merge',
          baseFilePath: baseFile,
          targetFilePath: targetFile,
          sourceFilePath: sourceFile,
          selectedCells: [{ visitId: 'V17', companyId: 'CO_A', field: 'walkingSegment' }],
        });
        assert.equal(planRes.ok, true);
        const plan = planRes.plan as FieldMergePlan;

        const commitRes = await svc1.handleInvoke({
          action: 'm2_commit_field_merge',
          mergeId: plan.mergeId,
          taskId: 'task-crash-b',
          crashHook: (stage: string) => {
            if (stage === 'after_publish_before_decision') {
              throw new Error('SIMULATED_CRASH_AFTER_PUBLISH_BEFORE_DECISION');
            }
          },
        });
        assert.equal(commitRes.ok, false);
        assert.match(String(commitRes.error), /SIMULATED_CRASH_AFTER_PUBLISH_BEFORE_DECISION/);

        // Target file IS already published with merged values (09:30 + 楼后 3 分钟 + 带访客证 + CO_B intact)
        assert.equal(readCell(targetFile, 'V17', 'CO_A', 'arrivalTime'), '09:30');
        assert.equal(readCell(targetFile, 'V17', 'CO_A', 'walkingSegment'), '楼后 3 分钟');
        assert.equal(readCell(targetFile, 'V17', 'CO_A', 'notes'), '带访客证');
        assert.equal(readCell(targetFile, 'V18', 'CO_B', 'arrivalTime'), '11:00');

        // Decision has NOT been written yet; op-log intent sits in `published`
        assert.equal(svc1.humanDecisionStore.listDecisions().length, 0);
        const unsettled = svc1.operationLog.listIntents({ unsettledOnly: true });
        assert.equal(unsettled.length, 1);
        assert.equal(unsettled[0]!.status, 'published');
        assert.deepEqual(unsettled[0]!.backfilledViews, []);
        mergeTxId = unsettled[0]!.txId;
      } finally {
        await svc1.dispose();
      }

      // 2. Restart #1: verifies live target SHA-256 === candidateValueDigest -> backfills human_decisions once -> reconciled
      let opLogBytesAfterR1 = '';
      let decisionsBytesAfterR1 = '';
      let intentsAfterR1: unknown;
      let decisionsAfterR1: unknown;
      const svc2 = new CollabLandingService({
        stateDir,
        extraAuthorizedDirs: [sharedDir],
      });
      try {
        const rep1 = await svc2.waitForStartupReconcile();
        const entry = rep1.entries.find((e) => e.txId === mergeTxId);
        assert.ok(entry);
        assert.equal(entry.outcome, 'reconciled_backfilled');
        assert.deepEqual(entry.backfilledViews, ['human_decisions']);
        assert.equal(rep1.requiresHumanReview, false);
        assert.deepEqual(rep1.lockedTargets, []);

        assert.equal(svc2.operationLog.getIntent(mergeTxId)?.status, 'reconciled');
        assert.deepEqual(svc2.operationLog.getIntent(mergeTxId)?.backfilledViews, [
          'human_decisions',
        ]);

        const decisions = svc2.humanDecisionStore.listDecisions();
        assert.equal(decisions.length, 1);
        assert.equal(decisions[0]!.source, 'human_cherrypick');
        assert.equal(decisions[0]!.provenance, 'human_verified');
        assert.equal(decisions[0]!.status, 'confirmed');
        assert.match(decisions[0]!.evidence ?? '', new RegExp(`txId=${mergeTxId}`));

        const state = svc2.getState();
        assert.equal(state.decisionGroups.verifiedConfirmed.length, 1);
        assert.deepEqual(state.lockedTargets, []);

        opLogBytesAfterR1 = fs.readFileSync(svc2.operationLog.getStorePath(), 'utf8');
        decisionsBytesAfterR1 = fs.readFileSync(svc2.humanDecisionStore.getStorePath(), 'utf8');
        intentsAfterR1 = svc2.operationLog.listIntents();
        decisionsAfterR1 = decisions;
      } finally {
        await svc2.dispose();
      }

      // 3. Restart #2: ZERO writes, ZERO duplicate decisions, byte-identical log & decision store!
      let restart2Writes = 0;
      const svc3 = new CollabLandingService({
        stateDir,
        extraAuthorizedDirs: [sharedDir],
        operationLogFaultHooks: {
          afterPersist: () => {
            restart2Writes += 1;
          },
        },
      });
      try {
        const rep2 = await svc3.waitForStartupReconcile();
        assert.equal(restart2Writes, 0);
        assert.equal(rep2.entries.find((e) => e.txId === mergeTxId)?.outcome, 'already_settled');
        assert.equal(svc3.humanDecisionStore.listDecisions().length, 1);
        assert.deepEqual(svc3.humanDecisionStore.listDecisions(), decisionsAfterR1);
        assert.deepEqual(svc3.operationLog.listIntents(), intentsAfterR1);
        assert.equal(fs.readFileSync(svc3.operationLog.getStorePath(), 'utf8'), opLogBytesAfterR1);
        assert.equal(
          fs.readFileSync(svc3.humanDecisionStore.getStorePath(), 'utf8'),
          decisionsBytesAfterR1,
        );
      } finally {
        await svc3.dispose();
      }

      // 4. Also verify M1 Handback Breakpoint (b): crash after publish before decision -> backfills once, 2x restart identical
      const m1Target = path.join(sharedDir, 'm1-route.xlsx');
      writeVisitWorkbook(m1Target, makeDefaultRows());
      const m1StateDir = path.join(path.dirname(stateDir), 'state-m1-bp-b');

      const m1Svc1 = new CollabLandingService({
        stateDir: m1StateDir,
        extraAuthorizedDirs: [sharedDir],
      });
      try {
        await m1Svc1.waitForStartupReconcile();
        const created = await m1Svc1.handleInvoke({
          action: 'm1_create_host_copy',
          sourceFilePath: m1Target,
          targetLabel: '第一站',
        });
        assert.equal(created.ok, true);
        const sess = created.session as HostCopySessionRecord;
        const edited = makeDefaultRows();
        edited[0]!.arrivalTime = '09:30';
        writeVisitWorkbook(sess.privateCopyPath, edited);

        const crashRes = await m1Svc1.handleInvoke({
          action: 'm1_commit_handback',
          sessionId: sess.sessionId,
          txId: 'tx_m1_bp_b',
          crashHook: (stage: string) => {
            if (stage === 'after_publish_before_decision') {
              throw new Error('SIMULATED_CRASH_M1_BEFORE_DECISION');
            }
          },
        });
        assert.equal(crashRes.ok, false);
        assert.equal(readCell(m1Target, 'V17', 'CO_A', 'arrivalTime'), '09:30');
        assert.equal(m1Svc1.humanDecisionStore.listDecisions().length, 0);
      } finally {
        await m1Svc1.dispose();
      }

      const m1Svc2 = new CollabLandingService({
        stateDir: m1StateDir,
        extraAuthorizedDirs: [sharedDir],
      });
      let m1IntentsR1: unknown;
      try {
        const rep = await m1Svc2.waitForStartupReconcile();
        assert.equal(rep.entries[0]!.outcome, 'reconciled_backfilled');
        assert.equal(m1Svc2.operationLog.getIntent('tx_m1_bp_b')?.status, 'reconciled');
        assert.equal(m1Svc2.humanDecisionStore.listDecisions().length, 1);
        m1IntentsR1 = m1Svc2.operationLog.listIntents();
      } finally {
        await m1Svc2.dispose();
      }

      let m1R2Writes = 0;
      const m1Svc3 = new CollabLandingService({
        stateDir: m1StateDir,
        extraAuthorizedDirs: [sharedDir],
        operationLogFaultHooks: {
          afterPersist: () => {
            m1R2Writes += 1;
          },
        },
      });
      try {
        const rep = await m1Svc3.waitForStartupReconcile();
        assert.equal(m1R2Writes, 0);
        assert.equal(rep.entries[0]!.outcome, 'already_settled');
        assert.equal(m1Svc3.humanDecisionStore.listDecisions().length, 1);
        assert.deepEqual(m1Svc3.operationLog.listIntents(), m1IntentsR1);
      } finally {
        await m1Svc3.dispose();
      }
    });
  });

  it('Breakpoint (c): crash AFTER outbound delivery intent persisted and BEFORE receipt -> NEVER resends across restarts, exposes lock/unknown, and read-only remote verification reconciles without resend', async () => {
    await withTempCollabEnv(async ({ tmpRoot, stateDir, sharedDir }) => {
      // --- Subcase 1: Real 127.0.0.1 ERP `commit_then_timeout` (committed on remote, host interrupted before receipt) ---
      // Start service #1 with real 127.0.0.1 test ERP server, inject `commit_then_timeout` on V17
      const svc1 = new CollabLandingService({
        stateDir,
        extraAuthorizedDirs: [sharedDir],
      });
      let itemId = '';
      let erpBaseUrl = '';
      let targetRef = '';

      try {
        await svc1.waitForStartupReconcile();
        const started = await svc1.handleInvoke({ action: 'm3_start_test_services' });
        assert.equal(started.ok, true);
        const servers = svc1.getRunningTestServers();
        assert.ok(servers.erpServer && servers.erpAddress);
        erpBaseUrl = servers.erpAddress.baseUrl;

        await svc1.handleInvoke({
          action: 'm3_set_erp_fault',
          mode: 'commit_then_timeout',
          businessId: 'V17',
          once: true,
        });

        const staged = await svc1.handleInvoke({
          action: 'm3_stage_erp',
          batchId: 'batch-crash-c',
          companyId: 'CO_A',
          visitId: 'V17',
          businessId: 'V17',
          evidenceLevel: 'independently_verified',
          fieldsToWrite: { arrivalTime: '09:30', walkingSegment: '楼后 3 分钟' },
        });
        assert.equal(staged.ok, true);
        const item = staged.item as DeliveryItemRecord;
        itemId = item.itemId;

        assert.equal((await svc1.handleInvoke({ action: 'm3_preview_item', itemId })).ok, true);
        assert.equal(
          (
            await svc1.handleInvoke({
              action: 'm3_approve_item',
              itemId,
              scopeSummary: '确认提交 V17 ERP 记录',
            })
          ).ok,
          true,
        );

        // Dispatch hits `commit_then_timeout`: ERP commits 1 record then drops socket!
        const dispatchRes = await svc1.handleInvoke({ action: 'm3_dispatch_item', itemId });
        assert.equal(dispatchRes.ok, true);
        const afterDispatchItem = svc1.deliveryManager.getItem(itemId);
        assert.equal(afterDispatchItem?.status, 'unknown');

        // Verify remote ERP actually committed exactly 1 record
        const statsAfterTimeout = await getLoopbackErpStats(erpBaseUrl);
        assert.equal(statsAfterTimeout.totalWriteAttempts, 1);
        assert.equal(statsAfterTimeout.committedCount, 1);

        // `markDispatchUnknown` proactively locked the delivery target in op-log (`indeterminate_locked`)
        const dispatchIntents = svc1.operationLog.listIntents({ kind: 'delivery_dispatch' });
        assert.equal(dispatchIntents.length, 1);
        assert.equal(dispatchIntents[0]!.status, 'indeterminate_locked');
        targetRef = dispatchIntents[0]!.targetRef;
        assert.ok(svc1.getState().lockedTargets.includes(targetRef));

        // Simulate host cold restarts #1 & #2 after `commit_then_timeout`:
        // Lock persists in `getState().lockedTargets`, item stays `unknown`, re-dispatch is blocked, 0 resends!
        const coldStateDir = path.join(tmpRoot, 'state-cold-restart');
        fs.cpSync(stateDir, coldStateDir, { recursive: true });
        const tightenPermissions = (dirPath: string): void => {
          fs.chmodSync(dirPath, 0o700);
          for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
            const full = path.join(dirPath, entry.name);
            if (entry.isDirectory()) {
              tightenPermissions(full);
            } else if (entry.isFile()) {
              fs.chmodSync(full, 0o600);
            }
          }
        };
        tightenPermissions(coldStateDir);

        const coldSvc1 = new CollabLandingService({ stateDir: coldStateDir });
        let coldIntentsR1: unknown;
        try {
          const coldRep1 = await coldSvc1.waitForStartupReconcile();
          assert.equal(coldRep1.requiresHumanReview, true);
          assert.ok(coldRep1.lockedTargets.includes(targetRef));
          assert.ok(coldSvc1.getState().lockedTargets.includes(targetRef));
          assert.equal(coldSvc1.getState().targetLocks.length, 1);
          assert.equal(coldSvc1.deliveryManager.getItem(itemId)?.status, 'unknown');

          // Attempting to re-dispatch while unknown/locked MUST fail and NEVER resend!
          const resendAttempt = await coldSvc1.handleInvoke({
            action: 'm3_dispatch_item',
            itemId,
          });
          assert.equal(resendAttempt.ok, false);

          const statsAfterColdR1 = await getLoopbackErpStats(erpBaseUrl);
          assert.equal(statsAfterColdR1.totalWriteAttempts, 1);
          assert.equal(statsAfterColdR1.committedCount, 1);
          coldIntentsR1 = coldSvc1.operationLog.listIntents();
        } finally {
          await coldSvc1.dispose();
        }

        // Cold Restart #2: ZERO writes, identical lock state, ZERO resends!
        let coldR2Writes = 0;
        const coldSvc2 = new CollabLandingService({
          stateDir: coldStateDir,
          operationLogFaultHooks: {
            afterPersist: () => {
              coldR2Writes += 1;
            },
          },
        });
        try {
          const coldRep2 = await coldSvc2.waitForStartupReconcile();
          assert.equal(coldR2Writes, 0);
          assert.equal(coldRep2.requiresHumanReview, true);
          assert.ok(coldRep2.lockedTargets.includes(targetRef));
          assert.ok(coldSvc2.getState().lockedTargets.includes(targetRef));
          assert.deepEqual(coldSvc2.operationLog.listIntents(), coldIntentsR1);

          const statsAfterColdR2 = await getLoopbackErpStats(erpBaseUrl);
          assert.equal(statsAfterColdR2.totalWriteAttempts, 1);
          assert.equal(statsAfterColdR2.committedCount, 1);
        } finally {
          await coldSvc2.dispose();
        }

        // Read-only `m3_verify_item` on live service confirms V17 on ERP without resending,
        // promotes `unknown -> verified`, and unlocks `targetRef`!
        const verifyRes = await svc1.handleInvoke({ action: 'm3_verify_item', itemId });
        assert.equal(verifyRes.ok, true);
        assert.equal(svc1.deliveryManager.getItem(itemId)?.status, 'verified');
        assert.deepEqual(svc1.getState().lockedTargets, []);

        const statsAfterVerify = await getLoopbackErpStats(erpBaseUrl);
        assert.equal(statsAfterVerify.totalWriteAttempts, 1);
        assert.equal(statsAfterVerify.committedCount, 1);

        // --- Subcase 1B: Hard SIGKILL crash while op-log intent is unsettled (`publishing`) and remote ERP ALREADY committed V17 ---
        const midFlightStateDir = path.join(tmpRoot, 'state-midflight-sigkill');
        const midSeedSvc = new CollabLandingService({ stateDir: midFlightStateDir });
        try {
          await midSeedSvc.waitForStartupReconcile();
          midSeedSvc.operationLog.recordIntent({
            txId: 'tx_midflight_erp_v17',
            kind: 'delivery_dispatch',
            targetRef: 'demo_erp_host_adapter:V17:CO_A',
            externalRef: 'V17:idem-midflight-1',
            viewsToBackfill: ['delivery_manifest'],
          });
          midSeedSvc.operationLog.markPublishing('tx_midflight_erp_v17', 'HTTP POST in flight');
        } finally {
          await midSeedSvc.dispose();
        }

        // Live Restart #1B with read-only `verifyDeliveryOnStartup` querying GET /api/visits/V17 (NEVER POST!)
        const erpClient = createLoopbackErpVerificationClient(erpBaseUrl);
        let lookupCalls = 0;
        const liveRestart1 = new CollabLandingService({
          stateDir: midFlightStateDir,
          verifyDeliveryOnStartup: async (intent) => {
            lookupCalls += 1;
            assert.equal(intent.kind, 'delivery_dispatch');
            const remote = await erpClient.getVisitByBusinessId('V17');
            if (remote && remote.commitCount === 1) {
              return {
                remoteReceipt: {
                  status: 'confirmed_exists',
                  evidence: `GET /api/visits/V17 confirmed commitCount=${remote.commitCount}`,
                },
              };
            }
            return { remoteReceipt: { status: 'unknown' } };
          },
        });
        let liveIntentsR1: unknown;
        try {
          const liveRep1 = await liveRestart1.waitForStartupReconcile();
          assert.equal(lookupCalls, 1);
          assert.equal(liveRep1.requiresHumanReview, false);
          assert.deepEqual(liveRep1.lockedTargets, []);
          assert.equal(liveRep1.entries[0]!.outcome, 'reconciled_backfilled');
          assert.equal(liveRestart1.operationLog.getIntent('tx_midflight_erp_v17')?.status, 'reconciled');

          // ERP STILL has exactly 1 attempt & 1 commit (ZERO resends!)
          const statsAfterLiveR1 = await getLoopbackErpStats(erpBaseUrl);
          assert.equal(statsAfterLiveR1.totalWriteAttempts, 1);
          assert.equal(statsAfterLiveR1.committedCount, 1);
          liveIntentsR1 = liveRestart1.operationLog.listIntents();
        } finally {
          await liveRestart1.dispose();
        }

        // Restart #2B: ZERO remote lookups, ZERO writes, ZERO resends!
        let liveR2Writes = 0;
        const liveRestart2 = new CollabLandingService({
          stateDir: midFlightStateDir,
          operationLogFaultHooks: {
            afterPersist: () => {
              liveR2Writes += 1;
            },
          },
          verifyDeliveryOnStartup: async () => {
            lookupCalls += 1;
            throw new Error('Should NOT re-query remote for already settled intent');
          },
        });
        try {
          const liveRep2 = await liveRestart2.waitForStartupReconcile();
          assert.equal(lookupCalls, 1);
          assert.equal(liveR2Writes, 0);
          assert.equal(liveRep2.entries[0]!.outcome, 'already_settled');
          assert.deepEqual(liveRestart2.operationLog.listIntents(), liveIntentsR1);

          const statsAfterLiveR2 = await getLoopbackErpStats(erpBaseUrl);
          assert.equal(statsAfterLiveR2.totalWriteAttempts, 1);
          assert.equal(statsAfterLiveR2.committedCount, 1);
        } finally {
          await liveRestart2.dispose();
        }
      } finally {
        await svc1.dispose();
      }

      // --- Subcase 2: Crash right AFTER outbound op-log `recordIntent` commits, BEFORE network send ---
      const preNetStateDir = path.join(tmpRoot, 'state-prenet-crash');
      const preNetSvc1 = new CollabLandingService({
        stateDir: preNetStateDir,
        operationLogFaultHooks: {
          afterPersist: (ctx) => {
            if (ctx.action === 'record_intent') {
              throw new Error('SIMULATED_CRASH_AFTER_DELIVERY_INTENT_BEFORE_SEND');
            }
          },
        },
      });
      let preNetTargetRef = '';
      let preNetItemId = '';
      try {
        await preNetSvc1.waitForStartupReconcile();
        await preNetSvc1.handleInvoke({ action: 'm3_start_test_services' });
        const erpUrl = preNetSvc1.getRunningTestServers().erpAddress!.baseUrl;

        const staged = await preNetSvc1.handleInvoke({
          action: 'm3_stage_erp',
          batchId: 'batch-prenet',
          companyId: 'CO_B',
          visitId: 'V18',
          businessId: 'V18',
          evidenceLevel: 'independently_verified',
          fieldsToWrite: { arrivalTime: '11:30' },
        });
        preNetItemId = (staged.item as DeliveryItemRecord).itemId;
        await preNetSvc1.handleInvoke({ action: 'm3_preview_item', itemId: preNetItemId });
        await preNetSvc1.handleInvoke({
          action: 'm3_approve_item',
          itemId: preNetItemId,
          scopeSummary: '确认提交 V18',
        });

        // Dispatch aborts right after op-log intent persisted on disk -> ZERO HTTP requests hit ERP
        const crashDispatch = await preNetSvc1.handleInvoke({
          action: 'm3_dispatch_item',
          itemId: preNetItemId,
        });
        assert.equal(crashDispatch.ok, false);
        assert.equal(crashDispatch.code, 'INTENT_PERSIST_FAILED');

        const statsBeforeRestart = await getLoopbackErpStats(erpUrl);
        assert.equal(statsBeforeRestart.totalWriteAttempts, 0);
        assert.equal(statsBeforeRestart.committedCount, 0);

        const intents = preNetSvc1.operationLog.listIntents({ kind: 'delivery_dispatch' });
        assert.equal(intents.length, 1);
        assert.equal(intents[0]!.status, 'intent_saved');
        preNetTargetRef = intents[0]!.targetRef;
      } finally {
        await preNetSvc1.dispose();
      }

      // Cold restart after pre-network crash: DeliveryStagingManager promotes `approved` item with existing
      // op-log intent to `unknown`, op-log locks target fail-closed, NEVER auto-resends!
      const preNetSvc2 = new CollabLandingService({ stateDir: preNetStateDir });
      try {
        const rep = await preNetSvc2.waitForStartupReconcile();
        assert.equal(rep.requiresHumanReview, true);
        assert.ok(rep.lockedTargets.includes(preNetTargetRef));
        assert.ok(preNetSvc2.getState().lockedTargets.includes(preNetTargetRef));
        assert.equal(preNetSvc2.deliveryManager.getItem(preNetItemId)?.status, 'unknown');

        // Re-dispatch attempt MUST be blocked
        const blocked = await preNetSvc2.handleInvoke({
          action: 'm3_dispatch_item',
          itemId: preNetItemId,
        });
        assert.equal(blocked.ok, false);
      } finally {
        await preNetSvc2.dispose();
      }
    });
  });

  it('Concurrent human edit after crash: NEVER rolls back, exposes lock in getState().lockedTargets, blocks new M1/M2 writes until explicit unlock_target', async () => {
    await withTempCollabEnv(async ({ stateDir, sharedDir }) => {
      const routeFile = path.join(sharedDir, 'route.xlsx');
      const baseFile = path.join(sharedDir, 'route-base.xlsx');
      const candFile = path.join(sharedDir, 'route-cand.xlsx');

      writeVisitWorkbook(routeFile, makeDefaultRows());
      writeVisitWorkbook(baseFile, makeDefaultRows());
      const candRows = makeDefaultRows();
      candRows[0]!.walkingSegment = '楼后 3 分钟';
      writeVisitWorkbook(candFile, candRows);

      let privateCopyPath = '';

      // 1. M1 commit crashes right after intent persisted (`oldValueDigest = sha(09:00)`, `candidateValueDigest = sha(09:30)`)
      const svc1 = new CollabLandingService({
        stateDir,
        extraAuthorizedDirs: [sharedDir],
      });
      try {
        await svc1.waitForStartupReconcile();
        const created = await svc1.handleInvoke({
          action: 'm1_create_host_copy',
          sourceFilePath: routeFile,
          targetLabel: '第一站',
        });
        assert.equal(created.ok, true);
        const session = created.session as HostCopySessionRecord;
        privateCopyPath = session.privateCopyPath;

        const editedV2 = makeDefaultRows();
        editedV2[0]!.arrivalTime = '09:30';
        writeVisitWorkbook(privateCopyPath, editedV2);

        const crashed = await svc1.handleInvoke({
          action: 'm1_commit_handback',
          sessionId: session.sessionId,
          txId: 'tx_concurrent_edit_lock',
          crashHook: (stage: string) => {
            if (stage === 'after_intent_saved') {
              throw new Error('CRASH_BEFORE_PUBLISH');
            }
          },
        });
        assert.equal(crashed.ok, false);
      } finally {
        await svc1.dispose();
      }

      // 2. While host is down, human edits route.xlsx directly to V3 (matches NEITHER V1 nor V2!)
      const humanV3Rows = makeDefaultRows();
      humanV3Rows[0]!.arrivalTime = '10:15';
      humanV3Rows[0]!.notes = '人工现场改签';
      const humanV3Digest = writeVisitWorkbook(routeFile, humanV3Rows);

      // 3. Restart #1: detects concurrent human edit -> NO rollback, locks routeFile, exposes lock in getState()
      const svc2 = new CollabLandingService({
        stateDir,
        extraAuthorizedDirs: [sharedDir],
      });
      try {
        const rep1 = await svc2.waitForStartupReconcile();
        assert.equal(rep1.requiresHumanReview, true);
        assert.deepEqual(rep1.lockedTargets, [routeFile]);
        assert.equal(
          rep1.entries.find((e) => e.txId === 'tx_concurrent_edit_lock')?.outcome,
          'indeterminate_locked',
        );

        const state1 = svc2.getState();
        assert.deepEqual(state1.lockedTargets, [routeFile]);
        assert.equal(state1.targetLocks.length, 1);
        assert.equal(state1.targetLocks[0]!.targetRef, routeFile);
        assert.equal(state1.targetLocks[0]!.preservedCandidatePath, privateCopyPath);

        // Both versions preserved intact on disk — ZERO blind rollback!
        assert.equal(computeFileSha256(routeFile), humanV3Digest);
        assert.equal(readCell(routeFile, 'V17', 'CO_A', 'arrivalTime'), '10:15');
        assert.equal(readCell(routeFile, 'V17', 'CO_A', 'notes'), '人工现场改签');
        assert.equal(readCell(privateCopyPath, 'V17', 'CO_A', 'arrivalTime'), '09:30');

        // Refuses new M1 handback write while target is locked
        const blockedCopyRes = await svc2.handleInvoke({
          action: 'm1_create_host_copy',
          sourceFilePath: routeFile,
          targetLabel: '锁写期新副本',
        });
        assert.equal(blockedCopyRes.ok, true);
        const blockedSession = blockedCopyRes.session as HostCopySessionRecord;
        const blockedEdit = makeDefaultRows();
        blockedEdit[0]!.arrivalTime = '10:45';
        writeVisitWorkbook(blockedSession.privateCopyPath, blockedEdit);

        const m1Blocked = await svc2.handleInvoke({
          action: 'm1_commit_handback',
          sessionId: blockedSession.sessionId,
        });
        assert.equal(m1Blocked.ok, false);
        assert.equal(m1Blocked.code, 'TARGET_LOCKED');
        assert.equal(computeFileSha256(routeFile), humanV3Digest);

        // Refuses new M2 field cherry-pick write while target is locked
        const m2PlanRes = await svc2.handleInvoke({
          action: 'm2_plan_field_merge',
          baseFilePath: baseFile,
          targetFilePath: routeFile,
          sourceFilePath: candFile,
          selectedCells: [{ visitId: 'V17', companyId: 'CO_A', field: 'walkingSegment' }],
        });
        assert.equal(m2PlanRes.ok, true);
        const m2Blocked = await svc2.handleInvoke({
          action: 'm2_commit_field_merge',
          mergeId: (m2PlanRes.plan as FieldMergePlan).mergeId,
        });
        assert.equal(m2Blocked.ok, true);
        assert.equal(
          (m2Blocked.result as CommitFieldCherryPickResult).status,
          'rejected_target_locked',
        );
        assert.equal(computeFileSha256(routeFile), humanV3Digest);
      } finally {
        await svc2.dispose();
      }

      // 4. Restart #2: lock persists with ZERO disk writes, V3 still untouched
      let restart2Writes = 0;
      const svc3 = new CollabLandingService({
        stateDir,
        extraAuthorizedDirs: [sharedDir],
        operationLogFaultHooks: {
          afterPersist: () => {
            restart2Writes += 1;
          },
        },
      });
      try {
        const rep2 = await svc3.waitForStartupReconcile();
        assert.equal(restart2Writes, 0);
        assert.equal(rep2.requiresHumanReview, true);
        assert.deepEqual(rep2.lockedTargets, [routeFile]);
        assert.deepEqual(svc3.getState().lockedTargets, [routeFile]);
        assert.equal(computeFileSha256(routeFile), humanV3Digest);

        // Explicit human resolution unlocks target via IPC `unlock_target`
        const unlockRes = await svc3.handleInvoke({
          action: 'unlock_target',
          targetRef: routeFile,
          resolutionNote: '人工核对 10:15 与 09:30 两版，确认以 10:15 为准',
        });
        assert.equal(unlockRes.ok, true);
        assert.deepEqual(svc3.getState().lockedTargets, []);
      } finally {
        await svc3.dispose();
      }

      // 5. Restart #3: remains unlocked and new writes succeed cleanly
      const svc4 = new CollabLandingService({
        stateDir,
        extraAuthorizedDirs: [sharedDir],
      });
      try {
        const rep3 = await svc4.waitForStartupReconcile();
        assert.equal(rep3.requiresHumanReview, false);
        assert.deepEqual(rep3.lockedTargets, []);
        assert.deepEqual(svc4.getState().lockedTargets, []);

        const postUnlockCopy = await svc4.handleInvoke({
          action: 'm1_create_host_copy',
          sourceFilePath: routeFile,
          targetLabel: '解锁后更新',
        });
        assert.equal(postUnlockCopy.ok, true);
        const sess = postUnlockCopy.session as HostCopySessionRecord;
        const nextRows = makeDefaultRows();
        nextRows[0]!.arrivalTime = '10:15';
        nextRows[0]!.notes = '解锁后正常写回';
        writeVisitWorkbook(sess.privateCopyPath, nextRows);

        const commitAfterUnlock = await svc4.handleInvoke({
          action: 'm1_commit_handback',
          sessionId: sess.sessionId,
        });
        assert.equal(commitAfterUnlock.ok, true);
        assert.equal((commitAfterUnlock.result as CommitHandbackResult).status, 'committed');
        assert.equal(readCell(routeFile, 'V17', 'CO_A', 'notes'), '解锁后正常写回');
      } finally {
        await svc4.dispose();
      }
    });
  });

  it('Guardrail 1 persist failure inside CollabLandingService fails closed with zero file or network side effects', async () => {
    await withTempCollabEnv(async ({ stateDir, sharedDir }) => {
      const routeFile = path.join(sharedDir, 'route.xlsx');
      const origDigest = writeVisitWorkbook(routeFile, makeDefaultRows());

      const svc = new CollabLandingService({
        stateDir,
        extraAuthorizedDirs: [sharedDir],
        operationLogFaultHooks: {
          beforeRename: () => {
            throw new Error('SIMULATED_DISK_FULL_ENOSPC');
          },
        },
      });
      try {
        await svc.waitForStartupReconcile();
        await svc.handleInvoke({ action: 'm3_start_test_services' });
        const erpUrl = svc.getRunningTestServers().erpAddress!.baseUrl;

        // 1. M1 Handback fails closed when op-log cannot persist intent -> target file untouched
        const created = await svc.handleInvoke({
          action: 'm1_create_host_copy',
          sourceFilePath: routeFile,
        });
        const sess = created.session as HostCopySessionRecord;
        const edited = makeDefaultRows();
        edited[0]!.arrivalTime = '09:45';
        writeVisitWorkbook(sess.privateCopyPath, edited);

        const m1Fail = await svc.handleInvoke({
          action: 'm1_commit_handback',
          sessionId: sess.sessionId,
        });
        assert.equal(m1Fail.ok, false);
        assert.equal(m1Fail.code, 'PERSISTENCE_FAILED');
        assert.equal(computeFileSha256(routeFile), origDigest);
        assert.equal(svc.operationLog.listIntents().length, 0);
        assert.equal(svc.humanDecisionStore.listDecisions().length, 0);

        // 2. M3 ERP dispatch fails closed when op-log cannot persist intent -> ZERO network requests sent
        const staged = await svc.handleInvoke({
          action: 'm3_stage_erp',
          batchId: 'batch-enospc',
          companyId: 'CO_A',
          visitId: 'V17',
          businessId: 'V17',
          evidenceLevel: 'independently_verified',
          fieldsToWrite: { arrivalTime: '09:45' },
        });
        const itemId = (staged.item as DeliveryItemRecord).itemId;
        await svc.handleInvoke({ action: 'm3_preview_item', itemId });
        await svc.handleInvoke({
          action: 'm3_approve_item',
          itemId,
          scopeSummary: '确认提交',
        });

        const m3Fail = await svc.handleInvoke({ action: 'm3_dispatch_item', itemId });
        assert.equal(m3Fail.ok, false);
        assert.equal(m3Fail.code, 'INTENT_PERSIST_FAILED');
        assert.equal(svc.operationLog.listIntents().length, 0);

        const stats = await getLoopbackErpStats(erpUrl);
        assert.equal(stats.totalWriteAttempts, 0);
        assert.equal(stats.committedCount, 0);
      } finally {
        await svc.dispose();
      }
    });
  });
});
