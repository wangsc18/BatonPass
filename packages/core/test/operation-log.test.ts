import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { OperationViewBackfillTarget } from '@batonpass/protocol';
import { HumanDecisionStore } from '../src/human-decisions.js';
import {
  canonicalizeJson,
  computeCanonicalDigest,
  computeFileSha256,
  DurableOperationLog,
  OperationLogError,
  type OperationPersistStage,
  type OperationStartupVerifier,
} from '../src/operation-log.js';

function withTempOpLogEnv(
  fn: (ctx: {
    tmpRoot: string;
    logDir: string;
    workspaceDir: string;
    privateDir: string;
  }) => Promise<void> | void,
): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.bp-m06-oplog-'));
  const logDir = path.join(tmpRoot, 'op-log');
  const workspaceDir = path.join(tmpRoot, 'workspace');
  const privateDir = path.join(tmpRoot, 'private-candidates');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(privateDir, { recursive: true });
  return Promise.resolve()
    .then(() => fn({ tmpRoot, logDir, workspaceDir, privateDir }))
    .finally(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });
}

describe('M0-6: DurableOperationLog & Crash Recovery (Codex §2.1 Guardrails 1 & 2)', () => {
  it('computeCanonicalDigest produces stable SHA-256 hex across key orderings and rejects circular graphs', () => {
    const a = {
      z: 1,
      a: [3, 2, { y: true, x: 'hello', skipMe: undefined }],
      nested: { b: -0, a: new Date(1_760_000_000_000) },
    };
    const b = {
      nested: { a: new Date(1_760_000_000_000), b: 0 },
      a: [3, 2, { x: 'hello', y: true }],
      z: 1,
    };

    const digestA = computeCanonicalDigest(a);
    const digestB = computeCanonicalDigest(b);
    assert.equal(digestA, digestB);
    assert.match(digestA, /^[0-9a-f]{64}$/);
    assert.equal(canonicalizeJson(a), canonicalizeJson(b));

    // Array order IS significant
    const reorderedArray = {
      ...b,
      a: [2, 3, { x: 'hello', y: true }],
    };
    assert.notEqual(computeCanonicalDigest(reorderedArray), digestA);

    // Circular structure fails closed
    const cyclic: Record<string, unknown> = { k: 1 };
    cyclic.self = cyclic;
    assert.throws(
      () => computeCanonicalDigest(cyclic),
      (err: unknown) => err instanceof OperationLogError && err.code === 'INVALID_INTENT',
    );
  });

  it('Guardrail 1: enforces 0o700/0o600 permissions, exact tmp->fsync->rename->dir-fsync sequence, and fail-closed on write failures', async () => {
    await withTempOpLogEnv(({ tmpRoot, logDir, workspaceDir }) => {
      const targetFile = path.join(workspaceDir, 'route.xlsx');
      const stages: OperationPersistStage[] = [];
      let clock = 1_760_000_000_000;

      const log = new DurableOperationLog({
        logDir,
        now: () => (clock += 100),
        faultHooks: {
          onPersistStage: (ctx) => {
            stages.push(ctx.stage);
          },
        },
      });

      assert.equal(fs.lstatSync(logDir).mode & 0o777, 0o700);

      const rec = log.recordIntent({
        txId: 'tx_durable_1',
        kind: 'field_cherrypick',
        targetRef: targetFile,
        oldValueDigest: computeCanonicalDigest('old'),
        candidateValueDigest: computeCanonicalDigest('new'),
        viewsToBackfill: ['process_tree', 'human_decisions'],
      });
      assert.equal(rec.status, 'intent_saved');
      assert.equal(fs.lstatSync(log.getStorePath()).mode & 0o777, 0o600);
      assert.deepEqual(stages, [
        'before_write_temp',
        'after_write_temp',
        'before_fsync_file',
        'after_fsync_file',
        'before_rename',
        'after_rename',
        'before_fsync_dir',
        'after_fsync_dir',
      ]);

      const diskBytesBeforeFaults = fs.readFileSync(log.getStorePath(), 'utf8');

      // Inject persistence failures at every durability hook and verify fail-closed + zero memory pollution
      for (const failStage of [
        'before_write_temp',
        'before_fsync_file',
        'before_rename',
        'before_fsync_dir',
      ] as const) {
        const faultLogDir = path.join(tmpRoot, `fault-${failStage}`);
        const base = new DurableOperationLog({ logDir: faultLogDir });
        base.recordIntent({
          txId: 'tx_seed',
          kind: 'host_edit_handback',
          targetRef: targetFile,
          oldValueDigest: computeCanonicalDigest('v0'),
          candidateValueDigest: computeCanonicalDigest('v1'),
        });
        const seededRaw = fs.readFileSync(base.getStorePath(), 'utf8');

        const failing = new DurableOperationLog({
          logDir: faultLogDir,
          faultHooks: {
            onPersistStage: (ctx) => {
              if (ctx.stage === failStage) {
                throw new Error(`simulated ${failStage} EIO`);
              }
            },
          },
        });

        assert.throws(
          () =>
            failing.recordIntent({
              txId: `tx_fail_${failStage}`,
              kind: 'host_edit_handback',
              targetRef: targetFile,
              oldValueDigest: computeCanonicalDigest('v1'),
              candidateValueDigest: computeCanonicalDigest('v2'),
            }),
          (err: unknown) => err instanceof OperationLogError && err.code === 'PERSISTENCE_FAILED',
        );

        // In-memory state must NOT be dirtied on any write failure
        assert.equal(failing.getIntent(`tx_fail_${failStage}`), undefined);
        assert.equal(failing.listIntents().length, 1);

        // Pre-rename failures must also leave disk file byte-identical and clean up staging tmp file
        if (failStage !== 'before_fsync_dir') {
          assert.equal(fs.readFileSync(base.getStorePath(), 'utf8'), seededRaw);
          const remainingTmp = fs.readdirSync(faultLogDir).filter((f) => f.endsWith('.tmp'));
          assert.deepEqual(remainingTmp, []);
        }
      }

      // Drop an orphan .tmp file as if killed with SIGKILL mid-write; reload must stay clean
      fs.writeFileSync(path.join(logDir, '.operation-log.99999.deadbeef.tmp'), '{broken', {
        mode: 0o600,
      });
      const reloaded = new DurableOperationLog({ logDir });
      assert.equal(reloaded.listIntents().length, 1);
      assert.equal(fs.readFileSync(log.getStorePath(), 'utf8'), diskBytesBeforeFaults);

      // Fail-closed on symlink store, overly broad permissions (0o644), and corrupt JSON
      const symlinkDir = path.join(tmpRoot, 'symlink-dir');
      fs.mkdirSync(symlinkDir, { mode: 0o700 });
      const realTarget = path.join(tmpRoot, 'real.json');
      fs.writeFileSync(realTarget, '{"version":1,"intents":[],"lockedTargets":[]}\n', {
        mode: 0o600,
      });
      fs.symlinkSync(realTarget, path.join(symlinkDir, 'operation-log.json'));
      assert.throws(
        () => new DurableOperationLog({ logDir: symlinkDir }),
        (err: unknown) => err instanceof OperationLogError && err.code === 'INVALID_STORE',
      );

      const widePermDir = path.join(tmpRoot, 'wide-perm-dir');
      fs.mkdirSync(widePermDir, { mode: 0o700 });
      const wideFile = path.join(widePermDir, 'operation-log.json');
      fs.writeFileSync(wideFile, '{"version":1,"intents":[],"lockedTargets":[]}\n', {
        mode: 0o644,
      });
      fs.chmodSync(wideFile, 0o644);
      assert.throws(
        () => new DurableOperationLog({ logDir: widePermDir }),
        (err: unknown) => err instanceof OperationLogError && err.code === 'INVALID_STORE',
      );

      const corruptDir = path.join(tmpRoot, 'corrupt-dir');
      fs.mkdirSync(corruptDir, { mode: 0o700 });
      fs.writeFileSync(path.join(corruptDir, 'operation-log.json'), '{not-json', { mode: 0o600 });
      assert.throws(
        () => new DurableOperationLog({ logDir: corruptDir }),
        (err: unknown) => err instanceof OperationLogError && err.code === 'INVALID_STORE',
      );
    });
  });

  it('enforces txId idempotency, rejects same txId with mismatched payload, and guards lifecycle transitions', async () => {
    await withTempOpLogEnv(({ logDir, workspaceDir }) => {
      const targetFile = path.join(workspaceDir, 'route.xlsx');
      let persistCount = 0;
      const log = new DurableOperationLog({
        logDir,
        faultHooks: {
          afterPersist: () => {
            persistCount += 1;
          },
        },
      });

      const first = log.recordIntent({
        txId: 'tx_idem_1',
        kind: 'field_cherrypick',
        targetRef: targetFile,
        oldValueDigest: computeCanonicalDigest('old'),
        candidateValueDigest: computeCanonicalDigest('cand'),
        selectedObjects: [{ visitId: 'V17', companyId: 'CO_A', fields: ['walkingSegment', 'notes'] }],
        viewsToBackfill: ['process_tree', 'human_decisions'],
        payload: { visitId: 'V17', delta: { b: 2, a: 1 } },
      });
      assert.equal(persistCount, 1);

      // Replaying same txId with canonically identical payload (different key order) returns existing without extra write
      const replay = log.recordIntent({
        txId: 'tx_idem_1',
        kind: 'field_cherrypick',
        targetRef: targetFile,
        oldValueDigest: computeCanonicalDigest('old'),
        candidateValueDigest: computeCanonicalDigest('cand'),
        selectedObjects: [{ visitId: 'V17', companyId: 'CO_A', fields: ['notes', 'walkingSegment'] }],
        viewsToBackfill: ['human_decisions', 'process_tree'],
        payload: { delta: { a: 1, b: 2 }, visitId: 'V17' },
      });
      assert.deepEqual(replay, first);
      assert.equal(persistCount, 1);

      // Same txId with tampered payload MUST throw PAYLOAD_MISMATCH
      assert.throws(
        () =>
          log.recordIntent({
            txId: 'tx_idem_1',
            kind: 'field_cherrypick',
            targetRef: targetFile,
            oldValueDigest: computeCanonicalDigest('old'),
            candidateValueDigest: computeCanonicalDigest('cand'),
            selectedObjects: [{ visitId: 'V17', companyId: 'CO_A', fields: ['walkingSegment', 'notes'] }],
            viewsToBackfill: ['process_tree', 'human_decisions'],
            payload: { visitId: 'V17', delta: { a: 1, b: 999 } },
          }),
        (err: unknown) => err instanceof OperationLogError && err.code === 'PAYLOAD_MISMATCH',
      );

      // Same txId with explicit payloadDigest identical, but altered targetRef MUST still throw PAYLOAD_MISMATCH
      assert.throws(
        () =>
          log.recordIntent({
            txId: 'tx_idem_1',
            kind: 'field_cherrypick',
            targetRef: path.join(workspaceDir, 'other.xlsx'),
            oldValueDigest: computeCanonicalDigest('old'),
            candidateValueDigest: computeCanonicalDigest('cand'),
            payloadDigest: first.payloadDigest,
          }),
        (err: unknown) => err instanceof OperationLogError && err.code === 'PAYLOAD_MISMATCH',
      );
      assert.equal(persistCount, 1);

      // Defensive cloning: mutating returned record cannot mutate store internals
      replay.viewsToBackfill.push('delivery_manifest');
      assert.deepEqual(log.getIntent('tx_idem_1')?.viewsToBackfill, [
        'process_tree',
        'human_decisions',
      ]);

      // Normal transitions + deduplicated view backfill + terminal transition guards
      log.markPublishing('tx_idem_1');
      log.markPublished('tx_idem_1', 'atomic rename verified');
      const bf1 = log.markViewBackfilled('tx_idem_1', 'process_tree');
      assert.deepEqual(bf1.backfilledViews, ['process_tree']);
      const writesBeforeDupBf = persistCount;
      const bf1Dup = log.markViewBackfilled('tx_idem_1', 'process_tree');
      assert.deepEqual(bf1Dup.backfilledViews, ['process_tree']);
      assert.equal(persistCount, writesBeforeDupBf); // no redundant write

      log.markViewBackfilled('tx_idem_1', 'human_decisions');
      const reconciled = log.markReconciled('tx_idem_1', 'all views synced');
      assert.equal(reconciled.status, 'reconciled');

      // Terminal reconciled tx cannot be cancelled or failed
      assert.throws(
        () => log.markCancelled('tx_idem_1', 'too late'),
        (err: unknown) => err instanceof OperationLogError && err.code === 'INVALID_TRANSITION',
      );
      assert.throws(
        () => log.markFailed('tx_idem_1', 'too late'),
        (err: unknown) => err instanceof OperationLogError && err.code === 'INVALID_TRANSITION',
      );

      // Query filtering
      assert.equal(log.listIntents({ kind: 'field_cherrypick', status: 'reconciled' }).length, 1);
      assert.equal(log.listIntents({ unsettledOnly: true }).length, 0);
    });
  });

  it('Crash Injection (a): crash after intent persisted and BEFORE side effect -> cancels cleanly and is identical across 2 restarts', async () => {
    await withTempOpLogEnv(async ({ logDir, workspaceDir, privateDir }) => {
      const targetFile = path.join(workspaceDir, 'route.xlsx');
      const candidatePath = path.join(privateDir, 'route-draft.xlsx');
      fs.writeFileSync(targetFile, 'ORIGINAL_ROUTE_V1');
      fs.writeFileSync(candidatePath, 'MERGED_ROUTE_V2');
      const oldDigest = computeFileSha256(targetFile)!;
      const candDigest = computeFileSha256(candidatePath)!;

      // Simulate abrupt crash immediately after intent commits to disk (before modifying targetFile)
      const preCrashLog = new DurableOperationLog({
        logDir,
        faultHooks: {
          afterPersist: (ctx) => {
            if (ctx.action === 'record_intent') {
              throw new Error('SIMULATED_CRASH_AFTER_INTENT_BEFORE_SIDE_EFFECT');
            }
          },
        },
      });

      assert.throws(
        () =>
          preCrashLog.recordIntent({
            txId: 'tx_crash_a',
            kind: 'field_cherrypick',
            targetRef: targetFile,
            oldValueDigest: oldDigest,
            candidateValueDigest: candDigest,
            candidatePath,
            viewsToBackfill: ['process_tree', 'human_decisions'],
          }),
        /SIMULATED_CRASH_AFTER_INTENT_BEFORE_SIDE_EFFECT/,
      );

      // Target file was NEVER modified
      assert.equal(fs.readFileSync(targetFile, 'utf8'), 'ORIGINAL_ROUTE_V1');

      const backfilledCalls: Array<{ txId: string; view: OperationViewBackfillTarget }> = [];
      let verifyCalls = 0;
      const verifier: OperationStartupVerifier = {
        verifyIntent: (intent) => {
          verifyCalls += 1;
          return { observedTargetDigest: computeFileSha256(intent.targetRef) };
        },
        backfillView: (intent, view) => {
          backfilledCalls.push({ txId: intent.txId, view });
        },
      };

      // Restart #1
      let writesRestart1 = 0;
      const restart1 = new DurableOperationLog({
        logDir,
        faultHooks: { afterPersist: () => (writesRestart1 += 1) },
      });
      const report1 = await restart1.reconcileOnStartup(verifier);
      assert.equal(verifyCalls, 1);
      assert.equal(backfilledCalls.length, 0);
      assert.equal(writesRestart1, 1);
      assert.equal(report1.requiresHumanReview, false);
      assert.deepEqual(report1.lockedTargets, []);
      assert.equal(report1.entries.length, 1);
      assert.equal(report1.entries[0]!.outcome, 'cancelled_not_executed');
      assert.equal(restart1.getIntent('tx_crash_a')?.status, 'cancelled');
      assert.equal(restart1.isTargetLocked(targetFile), false);
      assert.equal(fs.readFileSync(targetFile, 'utf8'), 'ORIGINAL_ROUTE_V1');

      const storeBytesAfterRestart1 = fs.readFileSync(restart1.getStorePath(), 'utf8');
      const stateAfterRestart1 = restart1.listIntents();

      // Restart #2 — must reach identical conclusion with ZERO re-verifies, ZERO backfills, ZERO disk writes
      let writesRestart2 = 0;
      const restart2 = new DurableOperationLog({
        logDir,
        faultHooks: { afterPersist: () => (writesRestart2 += 1) },
      });
      const report2 = await restart2.reconcileOnStartup(verifier);
      assert.equal(verifyCalls, 1);
      assert.equal(backfilledCalls.length, 0);
      assert.equal(writesRestart2, 0);
      assert.deepEqual(report2.lockedTargets, report1.lockedTargets);
      assert.equal(report2.requiresHumanReview, report1.requiresHumanReview);
      assert.equal(report2.entries[0]!.outcome, 'already_settled');
      assert.deepEqual(restart2.listIntents(), stateAfterRestart1);
      assert.equal(fs.readFileSync(restart2.getStorePath(), 'utf8'), storeBytesAfterRestart1);
    });
  });

  it('Crash Injection (b): crash after version published and BEFORE view backfill -> backfills once by txId and is identical across 2 restarts', async () => {
    await withTempOpLogEnv(async ({ logDir, workspaceDir, privateDir }) => {
      const targetFile = path.join(workspaceDir, 'route.xlsx');
      const candidatePath = path.join(privateDir, 'route-draft.xlsx');
      fs.writeFileSync(targetFile, 'ORIGINAL_ROUTE_V1');
      fs.writeFileSync(candidatePath, 'MERGED_ROUTE_V2');
      const oldDigest = computeFileSha256(targetFile)!;
      const candDigest = computeFileSha256(candidatePath)!;

      // Test both publishing-state crash (before markPublished) and published-state crash
      const logBeforeCrash = new DurableOperationLog({ logDir });
      logBeforeCrash.recordIntent({
        txId: 'tx_crash_b_publishing',
        kind: 'field_cherrypick',
        targetRef: targetFile,
        oldValueDigest: oldDigest,
        candidateValueDigest: candDigest,
        candidatePath,
        viewsToBackfill: ['process_tree', 'human_decisions'],
      });
      logBeforeCrash.markPublishing('tx_crash_b_publishing');

      // Publish new file atomically to targetFile, then CRASH before markPublished or view backfill!
      fs.copyFileSync(candidatePath, targetFile);
      assert.equal(computeFileSha256(targetFile), candDigest);

      const processTreeBackfills = new Map<string, number>();
      const decisionBackfills = new Map<string, number>();
      let verifyCalls = 0;
      let totalBackfillCalls = 0;

      const verifier: OperationStartupVerifier = {
        verifyIntent: (intent) => {
          verifyCalls += 1;
          return { observedTargetDigest: computeFileSha256(intent.targetRef) };
        },
        backfillView: (intent, view) => {
          totalBackfillCalls += 1;
          if (view === 'process_tree') {
            processTreeBackfills.set(intent.txId, (processTreeBackfills.get(intent.txId) ?? 0) + 1);
          } else if (view === 'human_decisions') {
            decisionBackfills.set(intent.txId, (decisionBackfills.get(intent.txId) ?? 0) + 1);
          }
          return { backfilled: true, evidence: `backfilled_${view}_for_${intent.txId}` };
        },
      };

      // Restart #1
      const restart1 = new DurableOperationLog({ logDir });
      const report1 = await restart1.reconcileOnStartup(verifier);
      assert.equal(verifyCalls, 1);
      assert.equal(totalBackfillCalls, 2);
      assert.equal(report1.requiresHumanReview, false);
      assert.deepEqual(report1.lockedTargets, []);
      assert.equal(report1.entries[0]!.outcome, 'reconciled_backfilled');
      assert.deepEqual(report1.entries[0]!.backfilledViews, ['process_tree', 'human_decisions']);
      assert.equal(restart1.getIntent('tx_crash_b_publishing')?.status, 'reconciled');
      assert.deepEqual(restart1.getIntent('tx_crash_b_publishing')?.backfilledViews, [
        'process_tree',
        'human_decisions',
      ]);
      assert.equal(processTreeBackfills.get('tx_crash_b_publishing'), 1);
      assert.equal(decisionBackfills.get('tx_crash_b_publishing'), 1);

      const storeBytesAfterRestart1 = fs.readFileSync(restart1.getStorePath(), 'utf8');
      const stateAfterRestart1 = restart1.listIntents();

      // Restart #2 — identical state, ZERO duplicate backfills, ZERO disk writes
      let writesRestart2 = 0;
      const restart2 = new DurableOperationLog({
        logDir,
        faultHooks: { afterPersist: () => (writesRestart2 += 1) },
      });
      const report2 = await restart2.reconcileOnStartup(verifier);
      assert.equal(verifyCalls, 1);
      assert.equal(totalBackfillCalls, 2);
      assert.equal(writesRestart2, 0);
      assert.equal(processTreeBackfills.get('tx_crash_b_publishing'), 1);
      assert.equal(decisionBackfills.get('tx_crash_b_publishing'), 1);
      assert.equal(report2.entries[0]!.outcome, 'already_settled');
      assert.deepEqual(report2.lockedTargets, report1.lockedTargets);
      assert.equal(report2.requiresHumanReview, report1.requiresHumanReview);
      assert.deepEqual(restart2.listIntents(), stateAfterRestart1);
      assert.equal(fs.readFileSync(restart2.getStorePath(), 'utf8'), storeBytesAfterRestart1);
    });
  });

  it('Crash Injection (c): crash right BEFORE decision persisted -> backfills ONLY missing decision view once and is identical across 2 restarts', async () => {
    await withTempOpLogEnv(async ({ tmpRoot, logDir, workspaceDir, privateDir }) => {
      const targetFile = path.join(workspaceDir, 'route.xlsx');
      const candidatePath = path.join(privateDir, 'host-copy.xlsx');
      const decisionsPath = path.join(tmpRoot, 'state', 'human-decisions.json');
      fs.writeFileSync(targetFile, 'STOP1_0900');
      fs.writeFileSync(candidatePath, 'STOP1_0930');
      const oldDigest = computeFileSha256(targetFile)!;
      const candDigest = computeFileSha256(candidatePath)!;

      const treeRecords: string[] = [];
      const logBeforeCrash = new DurableOperationLog({ logDir });
      logBeforeCrash.recordIntent({
        txId: 'tx_crash_c',
        kind: 'host_edit_handback',
        targetRef: targetFile,
        oldValueDigest: oldDigest,
        candidateValueDigest: candDigest,
        candidatePath,
        decisionRef: 'dec_tx_crash_c',
        viewsToBackfill: ['process_tree', 'human_decisions'],
      });
      logBeforeCrash.markPublishing('tx_crash_c');
      fs.copyFileSync(candidatePath, targetFile);
      logBeforeCrash.markPublished('tx_crash_c', 'host copy written back');

      // Process tree view succeeded and was recorded; CRASH occurs right BEFORE HumanDecisionStore writes!
      treeRecords.push('tx_crash_c');
      logBeforeCrash.markViewBackfilled('tx_crash_c', 'process_tree');

      const decisionsStore = new HumanDecisionStore({ storePath: decisionsPath });
      assert.equal(decisionsStore.listDecisions().length, 0);

      const backfillLog: OperationViewBackfillTarget[] = [];
      let verifyCalls = 0;

      const verifier: OperationStartupVerifier = {
        verifyIntent: (intent) => {
          verifyCalls += 1;
          const existingDecision = intent.decisionRef
            ? decisionsStore.getDecision(intent.decisionRef)
            : null;
          return {
            observedTargetDigest: computeFileSha256(intent.targetRef),
            alreadyBackfilledViews: existingDecision ? ['human_decisions'] : [],
          };
        },
        backfillView: (intent, view) => {
          backfillLog.push(view);
          if (view === 'process_tree') {
            treeRecords.push(intent.txId);
          } else if (view === 'human_decisions') {
            decisionsStore.recordDecision({
              decisionId: intent.decisionRef ?? `dec_${intent.txId}`,
              source: 'human_edit',
              provenance: 'human_verified',
              status: 'confirmed',
              scope: 'this_task',
              branchId: 'main',
              summary: '第一站已改成 09:30，仅这次拜访',
              evidence: `operation_log:${intent.txId}`,
            });
          }
        },
      };

      // Restart #1: process_tree was already backfilled -> MUST ONLY backfill human_decisions!
      const restart1 = new DurableOperationLog({ logDir });
      const report1 = await restart1.reconcileOnStartup(verifier);
      assert.equal(verifyCalls, 1);
      assert.deepEqual(backfillLog, ['human_decisions']);
      assert.deepEqual(treeRecords, ['tx_crash_c']); // NOT duplicated
      assert.equal(decisionsStore.listDecisions().length, 1);
      assert.equal(decisionsStore.getDecision('dec_tx_crash_c')?.status, 'confirmed');
      assert.equal(report1.entries[0]!.outcome, 'reconciled_backfilled');
      assert.deepEqual(report1.entries[0]!.backfilledViews, ['human_decisions']);
      assert.equal(restart1.getIntent('tx_crash_c')?.status, 'reconciled');
      assert.deepEqual(restart1.getIntent('tx_crash_c')?.backfilledViews, [
        'process_tree',
        'human_decisions',
      ]);

      const storeBytesAfterRestart1 = fs.readFileSync(restart1.getStorePath(), 'utf8');
      const stateAfterRestart1 = restart1.listIntents();

      // Restart #2: completely idempotent, zero writes, zero duplicate decisions
      let writesRestart2 = 0;
      const restart2 = new DurableOperationLog({
        logDir,
        faultHooks: { afterPersist: () => (writesRestart2 += 1) },
      });
      const report2 = await restart2.reconcileOnStartup(verifier);
      assert.equal(verifyCalls, 1);
      assert.deepEqual(backfillLog, ['human_decisions']);
      assert.equal(writesRestart2, 0);
      assert.equal(decisionsStore.listDecisions().length, 1);
      assert.deepEqual(treeRecords, ['tx_crash_c']);
      assert.equal(report2.entries[0]!.outcome, 'already_settled');
      assert.deepEqual(restart2.listIntents(), stateAfterRestart1);
      assert.equal(fs.readFileSync(restart2.getStorePath(), 'utf8'), storeBytesAfterRestart1);
    });
  });

  it('Crash Injection (c2): decision persisted on disk before markViewBackfilled crash -> alreadyBackfilledViews prevents duplicate write', async () => {
    await withTempOpLogEnv(async ({ tmpRoot, logDir, workspaceDir, privateDir }) => {
      const targetFile = path.join(workspaceDir, 'route.xlsx');
      const candidatePath = path.join(privateDir, 'host-copy.xlsx');
      const decisionsPath = path.join(tmpRoot, 'state', 'human-decisions.json');
      fs.writeFileSync(targetFile, 'V1');
      fs.writeFileSync(candidatePath, 'V2');

      const log1 = new DurableOperationLog({ logDir });
      log1.recordIntent({
        txId: 'tx_c2',
        kind: 'host_edit_handback',
        targetRef: targetFile,
        oldValueDigest: computeFileSha256(targetFile)!,
        candidateValueDigest: computeFileSha256(candidatePath)!,
        candidatePath,
        decisionRef: 'dec_c2',
        viewsToBackfill: ['human_decisions'],
      });
      log1.markPublishing('tx_c2');
      fs.copyFileSync(candidatePath, targetFile);
      log1.markPublished('tx_c2');

      // Decision WAS written to disk, then crash happened BEFORE markViewBackfilled ran
      const decisionsStore = new HumanDecisionStore({ storePath: decisionsPath });
      decisionsStore.recordDecision({
        decisionId: 'dec_c2',
        source: 'human_edit',
        provenance: 'human_verified',
        status: 'confirmed',
        branchId: 'main',
        summary: '第一站 09:30',
      });

      let backfillCalls = 0;
      const verifier: OperationStartupVerifier = {
        verifyIntent: (intent) => ({
          observedTargetDigest: computeFileSha256(intent.targetRef),
          alreadyBackfilledViews: decisionsStore.getDecision(intent.decisionRef!)
            ? ['human_decisions']
            : [],
        }),
        backfillView: () => {
          backfillCalls += 1;
        },
      };

      const r1 = new DurableOperationLog({ logDir });
      const rep1 = await r1.reconcileOnStartup(verifier);
      assert.equal(backfillCalls, 0);
      assert.equal(rep1.entries[0]!.outcome, 'reconciled_backfilled');
      assert.deepEqual(rep1.entries[0]!.backfilledViews, []);
      assert.equal(r1.getIntent('tx_c2')?.status, 'reconciled');
      assert.deepEqual(r1.getIntent('tx_c2')?.backfilledViews, ['human_decisions']);
      assert.equal(decisionsStore.listDecisions().length, 1);

      const r2 = new DurableOperationLog({ logDir });
      const rep2 = await r2.reconcileOnStartup(verifier);
      assert.equal(backfillCalls, 0);
      assert.equal(rep2.entries[0]!.outcome, 'already_settled');
      assert.deepEqual(r2.listIntents(), r1.listIntents());
    });
  });

  it('Concurrent human edit on target: NEVER rolls back, locks targetRef, preserves both versions, rejects new writes until human resolution', async () => {
    await withTempOpLogEnv(async ({ logDir, workspaceDir, privateDir }) => {
      const targetFile = path.join(workspaceDir, 'route.xlsx');
      const otherFile = path.join(workspaceDir, 'other.xlsx');
      const candidatePath = path.join(privateDir, 'candidate-v2.xlsx');

      fs.writeFileSync(targetFile, 'OLD_V1');
      fs.writeFileSync(otherFile, 'OTHER_V1');
      fs.writeFileSync(candidatePath, 'CANDIDATE_V2');
      const oldDigest = computeFileSha256(targetFile)!;
      const candDigest = computeFileSha256(candidatePath)!;

      const log1 = new DurableOperationLog({ logDir });
      log1.recordIntent({
        txId: 'tx_concurrent',
        kind: 'field_cherrypick',
        targetRef: targetFile,
        oldValueDigest: oldDigest,
        candidateValueDigest: candDigest,
        candidatePath,
        viewsToBackfill: ['process_tree', 'human_decisions'],
      });
      log1.markPublishing('tx_concurrent');

      // Concurrent human edit writes V3 directly to targetFile (matches neither V1 nor V2)
      fs.writeFileSync(targetFile, 'HUMAN_CONCURRENT_EDIT_V3');

      let verifyCalls = 0;
      let backfillCalls = 0;
      const verifier: OperationStartupVerifier = {
        verifyIntent: (intent) => {
          verifyCalls += 1;
          return { observedTargetDigest: computeFileSha256(intent.targetRef) };
        },
        backfillView: () => {
          backfillCalls += 1;
        },
      };

      // Restart #1: MUST lock targetRef, preserve candidatePath, and NEVER overwrite V3!
      const restart1 = new DurableOperationLog({ logDir });
      const report1 = await restart1.reconcileOnStartup(verifier);
      assert.equal(verifyCalls, 1);
      assert.equal(backfillCalls, 0);
      assert.equal(report1.requiresHumanReview, true);
      assert.deepEqual(report1.lockedTargets, [targetFile]);
      assert.equal(report1.entries[0]!.outcome, 'indeterminate_locked');
      assert.equal(report1.entries[0]!.preservedCandidatePath, candidatePath);
      assert.equal(restart1.getIntent('tx_concurrent')?.status, 'indeterminate_locked');
      assert.equal(restart1.isTargetLocked(targetFile), true);
      assert.equal(restart1.getTargetLock(targetFile)?.preservedCandidatePath, candidatePath);

      // Both versions preserved intact on disk — NO blind rollback!
      assert.equal(fs.readFileSync(targetFile, 'utf8'), 'HUMAN_CONCURRENT_EDIT_V3');
      assert.equal(fs.readFileSync(candidatePath, 'utf8'), 'CANDIDATE_V2');

      // New write targeting locked targetRef MUST be rejected
      assert.throws(
        () =>
          restart1.recordIntent({
            txId: 'tx_blocked_by_lock',
            kind: 'field_cherrypick',
            targetRef: targetFile,
            oldValueDigest: computeFileSha256(targetFile)!,
            candidateValueDigest: candDigest,
          }),
        (err: unknown) => err instanceof OperationLogError && err.code === 'TARGET_LOCKED',
      );

      // Unrelated targetRef remains writable
      const unrelated = restart1.recordIntent({
        txId: 'tx_unrelated',
        kind: 'host_edit_handback',
        targetRef: otherFile,
        oldValueDigest: computeFileSha256(otherFile)!,
        candidateValueDigest: computeCanonicalDigest('OTHER_V2'),
      });
      restart1.markCancelled(unrelated.txId, 'cleanup before restart2');

      const storeBytesBeforeRestart2 = fs.readFileSync(restart1.getStorePath(), 'utf8');

      // Restart #2: lock persists, ZERO writes, identical lock/review report, V3 untouched
      let writesRestart2 = 0;
      const restart2 = new DurableOperationLog({
        logDir,
        faultHooks: { afterPersist: () => (writesRestart2 += 1) },
      });
      assert.equal(restart2.isTargetLocked(targetFile), true);
      const report2 = await restart2.reconcileOnStartup(verifier);
      assert.equal(verifyCalls, 1);
      assert.equal(backfillCalls, 0);
      assert.equal(writesRestart2, 0);
      assert.equal(report2.requiresHumanReview, true);
      assert.deepEqual(report2.lockedTargets, [targetFile]);
      assert.equal(fs.readFileSync(targetFile, 'utf8'), 'HUMAN_CONCURRENT_EDIT_V3');
      assert.equal(fs.readFileSync(restart2.getStorePath(), 'utf8'), storeBytesBeforeRestart2);

      // Human reviews both versions and explicitly unlocks targetRef
      const unlockRes = restart2.unlockTargetAfterHumanResolution(
        targetFile,
        'Human compared V3 and candidate-v2, merged manually into V3',
      );
      assert.equal(unlockRes.unlocked, true);
      assert.equal(unlockRes.previousLock?.lockedByTxId, 'tx_concurrent');
      assert.equal(restart2.isTargetLocked(targetFile), false);
      assert.deepEqual(restart2.getLockedTargets(), []);

      // Restart #3: remains unlocked after reload and allows new intents
      const restart3 = new DurableOperationLog({ logDir });
      assert.equal(restart3.isTargetLocked(targetFile), false);
      const report3 = await restart3.reconcileOnStartup(verifier);
      assert.equal(report3.requiresHumanReview, false);
      assert.deepEqual(report3.lockedTargets, []);

      const nextTx = restart3.recordIntent({
        txId: 'tx_after_human_unlock',
        kind: 'field_cherrypick',
        targetRef: targetFile,
        oldValueDigest: computeFileSha256(targetFile)!,
        candidateValueDigest: computeCanonicalDigest('V4'),
      });
      assert.equal(nextTx.status, 'intent_saved');
    });
  });

  it('Published tx whose target reverted to oldValueDigest fails closed as indeterminate_locked (never silently cancels)', async () => {
    await withTempOpLogEnv(async ({ logDir, workspaceDir, privateDir }) => {
      const targetFile = path.join(workspaceDir, 'route.xlsx');
      const candidatePath = path.join(privateDir, 'cand.xlsx');
      fs.writeFileSync(targetFile, 'OLD_V1');
      fs.writeFileSync(candidatePath, 'CAND_V2');
      const oldDigest = computeFileSha256(targetFile)!;
      const candDigest = computeFileSha256(candidatePath)!;

      const log1 = new DurableOperationLog({ logDir });
      log1.recordIntent({
        txId: 'tx_reverted_after_publish',
        kind: 'host_edit_handback',
        targetRef: targetFile,
        oldValueDigest: oldDigest,
        candidateValueDigest: candDigest,
        candidatePath,
        viewsToBackfill: ['human_decisions'],
      });
      log1.markPublishing('tx_reverted_after_publish');
      log1.markPublished('tx_reverted_after_publish', 'published v2');
      // Meanwhile targetFile on disk is still/reverted to OLD_V1!

      const restart = new DurableOperationLog({ logDir });
      const report = await restart.reconcileOnStartup({
        verifyIntent: (intent) => ({
          observedTargetDigest: computeFileSha256(intent.targetRef),
        }),
      });
      assert.equal(report.entries[0]!.outcome, 'indeterminate_locked');
      assert.equal(restart.isTargetLocked(targetFile), true);
      assert.equal(report.requiresHumanReview, true);
    });
  });

  it('Outbound delivery_dispatch with incomplete log: NEVER triggers resend, only performs read-only remote lookup', async () => {
    await withTempOpLogEnv(async ({ tmpRoot }) => {
      // Case 1: ERP commit_then_timeout -> remote lookup confirms 1 record exists -> reconciled_backfilled, 0 resends
      {
        const logDir = path.join(tmpRoot, 'delivery-exists');
        const log1 = new DurableOperationLog({ logDir });
        log1.recordIntent({
          txId: 'tx_erp_timeout_exists',
          kind: 'delivery_dispatch',
          targetRef: 'erp:visit:V17:company:CO_B',
          externalRef: 'erp:V17:idem-key-2',
          viewsToBackfill: ['delivery_manifest'],
          payload: { businessId: 'V17', companyId: 'CO_B', arrivalTime: '10:30' },
        });
        log1.markPublishing('tx_erp_timeout_exists', 'HTTP POST sent; waiting for response');
        // Simulated crash / timeout before HTTP response returned!

        let remoteSendCalls = 0;
        let remoteLookupCalls = 0;
        const manifestBackfills: string[] = [];

        const verifier: OperationStartupVerifier = {
          verifyIntent: (intent) => {
            remoteLookupCalls += 1;
            assert.equal(intent.externalRef, 'erp:V17:idem-key-2');
            // Read-only GET /api/visits/V17 confirmed record already committed on ERP
            return {
              remoteReceipt: {
                status: 'confirmed_exists',
                evidence: 'GET /api/visits/V17 returned 1 committed record',
              },
            };
          },
          backfillView: (intent, view) => {
            assert.equal(view, 'delivery_manifest');
            manifestBackfills.push(intent.txId);
          },
        };

        const r1 = new DurableOperationLog({ logDir });
        const rep1 = await r1.reconcileOnStartup(verifier);
        assert.equal(remoteSendCalls, 0);
        assert.equal(remoteLookupCalls, 1);
        assert.deepEqual(manifestBackfills, ['tx_erp_timeout_exists']);
        assert.equal(rep1.entries[0]!.outcome, 'reconciled_backfilled');
        assert.equal(r1.getIntent('tx_erp_timeout_exists')?.status, 'reconciled');

        // Restart #2: zero lookups, zero resends, zero backfills
        const r2 = new DurableOperationLog({ logDir });
        const rep2 = await r2.reconcileOnStartup(verifier);
        assert.equal(remoteSendCalls, 0);
        assert.equal(remoteLookupCalls, 1);
        assert.deepEqual(manifestBackfills, ['tx_erp_timeout_exists']);
        assert.equal(rep2.entries[0]!.outcome, 'already_settled');
        assert.deepEqual(r2.listIntents(), r1.listIntents());
      }

      // Case 2: Remote lookup returns unknown OR throws timeout -> locks targetRef, NEVER resends
      {
        const logDir = path.join(tmpRoot, 'delivery-unknown');
        const log1 = new DurableOperationLog({ logDir });
        log1.recordIntent({
          txId: 'tx_smtp_unknown',
          kind: 'delivery_dispatch',
          targetRef: 'smtp:company-a@example.test',
          externalRef: '<msg-001@batonpass.local>',
          viewsToBackfill: ['delivery_manifest'],
        });
        log1.markPublishing('tx_smtp_unknown');

        log1.recordIntent({
          txId: 'tx_erp_lookup_error',
          kind: 'delivery_dispatch',
          targetRef: 'erp:visit:V18:company:CO_A',
          externalRef: 'erp:V18:idem-key-9',
          viewsToBackfill: ['delivery_manifest'],
        });
        log1.markPublishing('tx_erp_lookup_error');

        let remoteSendCalls = 0;
        const verifier: OperationStartupVerifier = {
          verifyIntent: (intent) => {
            if (intent.txId === 'tx_smtp_unknown') {
              return {
                remoteReceipt: {
                  status: 'unknown',
                  evidence: 'Mailbox query inconclusive',
                },
              };
            }
            throw new Error('ECONNREFUSED querying remote ERP');
          },
        };

        const r1 = new DurableOperationLog({ logDir });
        const rep1 = await r1.reconcileOnStartup(verifier);
        assert.equal(remoteSendCalls, 0);
        assert.equal(rep1.requiresHumanReview, true);
        assert.deepEqual(rep1.lockedTargets, [
          'erp:visit:V18:company:CO_A',
          'smtp:company-a@example.test',
        ]);
        assert.equal(r1.getIntent('tx_smtp_unknown')?.status, 'indeterminate_locked');
        assert.equal(r1.getIntent('tx_erp_lookup_error')?.status, 'indeterminate_locked');

        // Locked delivery targets refuse any new dispatch attempt
        assert.throws(
          () =>
            r1.recordIntent({
              txId: 'tx_smtp_resend_attempt',
              kind: 'delivery_dispatch',
              targetRef: 'smtp:company-a@example.test',
              externalRef: '<msg-002@batonpass.local>',
            }),
          (err: unknown) => err instanceof OperationLogError && err.code === 'TARGET_LOCKED',
        );

        // Restart #2: still locked, still 0 resends
        const r2 = new DurableOperationLog({ logDir });
        const rep2 = await r2.reconcileOnStartup(verifier);
        assert.equal(remoteSendCalls, 0);
        assert.deepEqual(rep2.lockedTargets, rep1.lockedTargets);
        assert.equal(rep2.requiresHumanReview, true);
      }

      // Case 3: Remote lookup definitively confirms absent -> cancelled_not_executed, still NEVER auto-resends
      {
        const logDir = path.join(tmpRoot, 'delivery-absent');
        const log1 = new DurableOperationLog({ logDir });
        log1.recordIntent({
          txId: 'tx_erp_absent',
          kind: 'delivery_dispatch',
          targetRef: 'erp:visit:V19:company:CO_B',
          externalRef: 'erp:V19:idem-key-3',
          viewsToBackfill: ['delivery_manifest'],
        });
        log1.markPublishing('tx_erp_absent');

        let remoteSendCalls = 0;
        const r1 = new DurableOperationLog({ logDir });
        const rep1 = await r1.reconcileOnStartup({
          verifyIntent: () => ({
            remoteReceipt: {
              status: 'confirmed_absent',
              evidence: 'GET /api/visits/V19 returned 404 (0 commits)',
            },
          }),
        });
        assert.equal(remoteSendCalls, 0);
        assert.equal(rep1.entries[0]!.outcome, 'cancelled_not_executed');
        assert.equal(r1.getIntent('tx_erp_absent')?.status, 'cancelled');
        assert.equal(r1.isTargetLocked('erp:visit:V19:company:CO_B'), false);
      }
    });
  });

  it('Crash mid-backfill during reconcileOnStartup resumes only remaining views on next restart with zero duplicates', async () => {
    await withTempOpLogEnv(async ({ logDir, workspaceDir, privateDir }) => {
      const targetFile = path.join(workspaceDir, 'route.xlsx');
      const candidatePath = path.join(privateDir, 'draft.xlsx');
      fs.writeFileSync(targetFile, 'OLD');
      fs.writeFileSync(candidatePath, 'NEW');

      const log1 = new DurableOperationLog({ logDir });
      log1.recordIntent({
        txId: 'tx_mid_bf',
        kind: 'field_cherrypick',
        targetRef: targetFile,
        oldValueDigest: computeFileSha256(targetFile)!,
        candidateValueDigest: computeFileSha256(candidatePath)!,
        candidatePath,
        viewsToBackfill: ['process_tree', 'human_decisions', 'candidate_registry'],
      });
      log1.markPublishing('tx_mid_bf');
      fs.copyFileSync(candidatePath, targetFile);

      const backfillHistory: OperationViewBackfillTarget[] = [];
      let failDecisionOnce = true;

      const verifier: OperationStartupVerifier = {
        verifyIntent: (intent) => ({
          observedTargetDigest: computeFileSha256(intent.targetRef),
        }),
        backfillView: (_intent, view) => {
          if (view === 'human_decisions' && failDecisionOnce) {
            failDecisionOnce = false;
            throw new Error('SIMULATED_CRASH_BEFORE_DECISION_BACKFILL');
          }
          backfillHistory.push(view);
        },
      };

      // Restart #1: process_tree backfills and persists, then crashes on human_decisions
      const r1 = new DurableOperationLog({ logDir });
      await assert.rejects(
        () => r1.reconcileOnStartup(verifier),
        /SIMULATED_CRASH_BEFORE_DECISION_BACKFILL/,
      );
      assert.deepEqual(backfillHistory, ['process_tree']);
      assert.equal(r1.getIntent('tx_mid_bf')?.status, 'published');
      assert.deepEqual(r1.getIntent('tx_mid_bf')?.backfilledViews, ['process_tree']);

      // Restart #2: skips process_tree, backfills human_decisions + candidate_registry, reconciles
      const r2 = new DurableOperationLog({ logDir });
      const rep2 = await r2.reconcileOnStartup(verifier);
      assert.deepEqual(backfillHistory, ['process_tree', 'human_decisions', 'candidate_registry']);
      assert.equal(rep2.entries[0]!.outcome, 'reconciled_backfilled');
      assert.deepEqual(rep2.entries[0]!.backfilledViews, ['human_decisions', 'candidate_registry']);
      assert.equal(r2.getIntent('tx_mid_bf')?.status, 'reconciled');

      // Restart #3: complete no-op
      const r3 = new DurableOperationLog({ logDir });
      const rep3 = await r3.reconcileOnStartup(verifier);
      assert.deepEqual(backfillHistory, ['process_tree', 'human_decisions', 'candidate_registry']);
      assert.equal(rep3.entries[0]!.outcome, 'already_settled');
      assert.deepEqual(r3.listIntents(), r2.listIntents());
    });
  });
});
