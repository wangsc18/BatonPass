import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  HumanDecisionError,
  HumanDecisionStore,
} from '../src/index.js';

function withTempDecisionsEnv(
  fn: (ctx: { tmpRoot: string; storePath: string }) => Promise<void> | void,
): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.bp-stage6b-decisions-'));
  const storePath = path.join(tmpRoot, 'state', 'human-decisions.json');
  return Promise.resolve()
    .then(() => fn({ tmpRoot, storePath }))
    .finally(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });
}

describe('Stage 6B: HumanDecisionStore (0o600 persistence, CoW persist-first, lifecycle & branch scoping)', () => {
  it('persists atomically with 0o600 mode, strips host paths/secrets, runs full lifecycle transitions, and scopes getActiveForBranch with permanent_preference', async () => {
    await withTempDecisionsEnv(({ tmpRoot, storePath }) => {
      let clock = 1_760_000_000_000;
      const store = new HumanDecisionStore({ storePath, now: () => (clock += 1_000) });

      // 1. Record branch-scoped verified human decision + permanent preference + second branch decision
      const d1 = store.recordDecision({
        source: 'bp_ask',
        provenance: 'human_verified',
        summary: '选定深蓝配色 /Users/alice/secret Bearer sk-ant-secret123456',
        targetObject: 'chart.palette',
        value: 'deep_blue',
        branchId: 'br_main',
        anchorNodeId: 'node_10',
        workspaceRevision: 4,
        scope: 'branch_only',
        evidence: 'bp.ask ask_123 selected opt_2',
      });
      assert.equal(d1.status, 'confirmed');
      assert.equal(d1.provenance, 'human_verified');
      assert.equal(d1.summary.includes('/Users/alice'), false);
      assert.equal(d1.summary.includes('sk-ant-secret123456'), false);
      assert.equal(fs.lstatSync(storePath).mode & 0o777, 0o600);
      assert.equal(fs.lstatSync(path.dirname(storePath)).mode & 0o777, 0o700);

      const dPerm = store.recordDecision({
        source: 'manual_note',
        provenance: 'human_verified',
        summary: '所有对外表格一律保留两位小数',
        branchId: 'br_main',
        scope: 'permanent_preference',
      });
      const dOtherBranch = store.recordDecision({
        source: 'handoff',
        provenance: 'agent_reported',
        summary: '草稿分支 B 临时改为浅灰主题',
        branchId: 'br_0002_b',
        scope: 'branch_only',
      });

      // 2. Full lifecycle transitions on d1: recorded -> received -> applied -> verified
      const r1 = store.markReceived(d1.decisionId, 'agent claude-01 read bp.context');
      assert.equal(r1.status, 'received');
      const a1 = store.markApplied(d1.decisionId, 'updated styles.css');
      assert.equal(a1.status, 'applied');
      const v1 = store.markVerified(d1.decisionId, 'visual screenshot confirmed');
      assert.equal(v1.status, 'verified');

      // Conflict & retract transitions
      const dConflict = store.recordDecision({
        source: 'approval',
        provenance: 'human_verified',
        summary: '先不要推送远程',
        branchId: 'br_main',
        scope: 'this_turn',
      });
      const c1 = store.markConflict(dConflict.decisionId, 'context drifted to another branch');
      assert.equal(c1.status, 'conflict');

      const dRetracted = store.recordDecision({
        source: 'bp_ask',
        provenance: 'human_verified',
        summary: '旧决策待撤回',
        branchId: 'br_main',
        scope: 'branch_only',
      });
      const rt1 = store.retractDecision(dRetracted.decisionId, '人类改为新方案');
      assert.equal(rt1.status, 'retracted');

      // Retracted decisions cannot be marked verified/applied (fail-closed)
      assert.throws(
        () => store.markVerified(dRetracted.decisionId),
        (err: unknown) => err instanceof HumanDecisionError && err.code === 'INVALID_TRANSITION',
      );
      assert.throws(
        () => store.markApplied('dec_nonexistent'),
        (err: unknown) => err instanceof HumanDecisionError && err.code === 'DECISION_NOT_FOUND',
      );

      // 3. getActiveForBranch returns newest-first non-retracted branch decisions (including unresolved conflicts so Agents see them!) + permanent_preference, excluding retracted & other branches!
      const activeMain = store.getActiveForBranch('br_main');
      assert.deepEqual(
        activeMain.map((d) => d.decisionId),
        [dConflict.decisionId, dPerm.decisionId, d1.decisionId],
      );

      const activeBranchB = store.getActiveForBranch('br_0002_b');
      assert.deepEqual(
        activeBranchB.map((d) => d.decisionId),
        [dOtherBranch.decisionId, dPerm.decisionId],
      );

      // listDecisions filtering
      assert.equal(store.listDecisions({ status: 'verified' }).length, 1);
      assert.equal(store.listDecisions({ provenance: 'agent_reported' }).length, 1);
      assert.equal(store.listDecisions({ branchId: 'br_0002_b' }).length, 1);

      // 4. Reload from disk preserves every decision and status
      const reloaded = new HumanDecisionStore({ storePath, now: () => clock });
      assert.equal(reloaded.getDecision(d1.decisionId)?.status, 'verified');
      assert.equal(reloaded.getDecision(dConflict.decisionId)?.status, 'conflict');
      assert.equal(reloaded.getDecision(dRetracted.decisionId)?.status, 'retracted');
      assert.equal(reloaded.getActiveForBranch('br_main').length, 3);

      // 5. Codex Appendix E CoW persist-first: symlink target throws AND leaves memory 100% untouched!
      const decoy = path.join(tmpRoot, 'decoy-decisions.json');
      fs.writeFileSync(decoy, '{"version":1,"decisions":[]}', { mode: 0o600 });
      fs.unlinkSync(storePath);
      fs.symlinkSync(decoy, storePath);

      const beforeMem = JSON.stringify(reloaded.listDecisions());
      assert.throws(
        () =>
          reloaded.recordDecision({
            source: 'bp_ask',
            provenance: 'human_verified',
            summary: '不得污染内存',
            branchId: 'br_main',
          }),
        /symlink/i,
      );
      assert.equal(JSON.stringify(reloaded.listDecisions()), beforeMem);
      assert.throws(() => reloaded.retractDecision(d1.decisionId, 'fail'), /symlink/i);
      assert.equal(reloaded.getDecision(d1.decisionId)?.status, 'verified');

      // 6. Fail-closed load checks: symlink, broad permissions, corrupt JSON
      assert.throws(() => new HumanDecisionStore({ storePath }), /symlink/i);
      fs.unlinkSync(storePath);
      fs.writeFileSync(storePath, '{"version":1,"decisions":[]}', { mode: 0o644 });
      assert.throws(() => new HumanDecisionStore({ storePath }), /broad permissions|0600/i);
      fs.chmodSync(storePath, 0o600);
      fs.writeFileSync(storePath, '{bad-json', { mode: 0o600 });
      assert.throws(() => new HumanDecisionStore({ storePath }), /Corrupted human-decisions JSON/i);
    });
  });

  it('bounds store capacity by evicting oldest terminal decisions first while preserving active ones', async () => {
    await withTempDecisionsEnv(({ storePath }) => {
      let clock = 1_760_000_000_000;
      const store = new HumanDecisionStore({ storePath, maxDecisions: 3, now: () => (clock += 1_000) });

      const a1 = store.recordDecision({
        source: 'bp_ask',
        provenance: 'human_verified',
        summary: '终态待清理 #1',
        branchId: 'br_main',
      });
      store.retractDecision(a1.decisionId, 'superseded');

      const a2 = store.recordDecision({
        source: 'bp_ask',
        provenance: 'human_verified',
        summary: '活跃决策 #2',
        branchId: 'br_main',
      });
      const a3 = store.recordDecision({
        source: 'bp_ask',
        provenance: 'human_verified',
        summary: '活跃决策 #3',
        branchId: 'br_main',
      });
      // Adding 4th evicts retracted a1 first, keeping a2, a3, a4!
      const a4 = store.recordDecision({
        source: 'bp_ask',
        provenance: 'human_verified',
        summary: '活跃决策 #4',
        branchId: 'br_main',
      });
      assert.equal(store.listDecisions().length, 3);
      assert.equal(store.getDecision(a1.decisionId), null);
      assert.ok(store.getDecision(a2.decisionId));
      assert.ok(store.getDecision(a3.decisionId));
      assert.ok(store.getDecision(a4.decisionId));
    });
  });

  it('M0-3: preserves taskId/objectId/reason/expiresAt/supersededBy & observed status across all 5 round-trips (write, read, restart, legacy upgrade, IPC) and enforces strict grouped/task/branch isolation', async () => {
    await withTempDecisionsEnv(({ tmpRoot, storePath }) => {
      let clock = 1_760_100_000_000;
      const store = new HumanDecisionStore({ storePath, now: () => (clock += 1_000) });

      // 1. Write rich M0-3 records covering all buckets + cross-branch taskId + legacy-like no-taskId
      const dVerifiedTask = store.recordDecision({
        source: 'human_ask',
        provenance: 'human_verified',
        summary: '第一站延后到 09:30，仅这次拜访',
        targetObject: 'arrivalTime',
        objectId: 'V17:company_a',
        value: '09:30',
        taskId: 'task-visit-17',
        branchId: 'br_main',
        anchorNodeId: 'node_10',
        workspaceRevision: 3,
        scope: 'this_task',
        status: 'confirmed',
        reason: '客户前台要求避开早高峰 /Users/alice/secret',
        expiresAt: clock + 3_600_000,
      });

      const dBranchOnlySameTask = store.recordDecision({
        source: 'human_pin',
        provenance: 'human_verified',
        summary: '仅主分支保留正门备注',
        objectId: 'V17:company_a',
        taskId: 'task-visit-17',
        branchId: 'br_main',
        scope: 'this_branch',
        reason: '乙支测试访客入口不沿用此备注',
      });

      const dOtherTaskSameBranch = store.recordDecision({
        source: 'human_ask',
        provenance: 'human_verified',
        summary: '另一任务：改用红色图表',
        taskId: 'task-other-99',
        branchId: 'br_main',
        scope: 'this_task',
      });

      // Legacy-style record WITHOUT taskId (even if scope === 'this_task'): MUST NOT leak across branches!
      const dNoTaskId = store.recordDecision({
        source: 'human_ask',
        provenance: 'human_verified',
        summary: '旧记录无 taskId，严格限于 br_main',
        branchId: 'br_main',
        scope: 'this_task',
      });

      // System-observed edit -> defaults to status 'observed'
      const dObservedEdit = store.recordDecision({
        source: 'human_edit',
        provenance: 'system_observed',
        summary: '观察到修改了备注单元格',
        objectId: 'V17:company_a',
        taskId: 'task-visit-17',
        branchId: 'br_main',
        scope: 'this_task',
      });
      assert.equal(dObservedEdit.status, 'observed');

      // Conflict, expired, superseded, and agent_reported records -> all belong strictly in attentionRequired
      const dConflict = store.recordDecision({
        source: 'human_edit',
        provenance: 'system_observed',
        summary: '时间发生冲突待人工确认',
        taskId: 'task-visit-17',
        branchId: 'br_main',
        scope: 'this_task',
        status: 'conflict',
      });

      const dExpired = store.recordDecision({
        source: 'human_ask',
        provenance: 'human_verified',
        summary: '已过期的临时报价锁定',
        taskId: 'task-visit-17',
        branchId: 'br_main',
        scope: 'this_task',
        status: 'confirmed',
        expiresAt: clock - 500,
      });

      const dOldToSupersede = store.recordDecision({
        source: 'human_ask',
        provenance: 'human_verified',
        summary: '旧方案：正门进入',
        taskId: 'task-visit-17',
        branchId: 'br_main',
        scope: 'this_task',
        status: 'confirmed',
      });
      const dSuperseded = store.markSuperseded(
        dOldToSupersede.decisionId,
        dVerifiedTask.decisionId,
        '被新确认方案替代',
      );
      assert.equal(dSuperseded.supersededBy, dVerifiedTask.decisionId);

      const dAgentReported = store.recordDecision({
        source: 'human_pin',
        provenance: 'agent_reported',
        summary: 'Agent 自报备注（不可冒充已确认）',
        taskId: 'task-visit-17',
        branchId: 'br_main',
        scope: 'this_task',
        status: 'confirmed',
      });

      // 2. Read & sanitize checks
      const readBack = store.getDecision(dVerifiedTask.decisionId)!;
      assert.equal(readBack.taskId, 'task-visit-17');
      assert.equal(readBack.objectId, 'V17:company_a');
      assert.equal(readBack.reason?.includes('/Users/alice'), false);
      assert.ok(readBack.reason?.includes('客户前台要求避开早高峰'));
      assert.equal(readBack.expiresAt, dVerifiedTask.expiresAt);
      assert.equal(store.listDecisions({ taskId: 'task-visit-17' }).length, 7);
      assert.equal(store.listDecisions({ objectId: 'V17:company_a' }).length, 3);

      // Grouped query on br_main for task-visit-17:
      // - verifiedConfirmed: dVerifiedTask, dBranchOnlySameTask, dNoTaskId (on br_main!) — NEVER dOtherTaskSameBranch, dObservedEdit, dConflict, dExpired, dSuperseded, dAgentReported!
      const groupedMain = store.getGroupedForContext({
        branchId: 'br_main',
        taskId: 'task-visit-17',
        now: clock,
      });
      assert.deepEqual(
        groupedMain.verifiedConfirmed.map((d) => d.decisionId).sort(),
        [dVerifiedTask.decisionId, dBranchOnlySameTask.decisionId, dNoTaskId.decisionId].sort(),
      );
      assert.deepEqual(
        groupedMain.observedOnly.map((d) => d.decisionId),
        [dObservedEdit.decisionId],
      );
      assert.deepEqual(
        groupedMain.attentionRequired.map((d) => d.decisionId).sort(),
        [
          dConflict.decisionId,
          dExpired.decisionId,
          dOldToSupersede.decisionId,
          dAgentReported.decisionId,
        ].sort(),
      );
      assert.equal(
        groupedMain.verifiedConfirmed.some((d) => d.decisionId === dOtherTaskSameBranch.decisionId),
        false,
        'Different taskId on same branch MUST NOT leak into task-visit-17',
      );

      // Grouped query on sibling branch `br_0002_b` for SAME task `task-visit-17`:
      // - Cross-branch `this_task` with matching `taskId` IS visible (`dVerifiedTask`, `dObservedEdit`, etc.)
      // - `this_branch` (`dBranchOnlySameTask`) does NOT cross branches
      // - Legacy record WITHOUT `taskId` (`dNoTaskId`) MUST NOT leak to `br_0002_b`!
      const groupedBranchB = store.getGroupedForContext({
        branchId: 'br_0002_b',
        taskId: 'task-visit-17',
        now: clock,
      });
      assert.deepEqual(
        groupedBranchB.verifiedConfirmed.map((d) => d.decisionId),
        [dVerifiedTask.decisionId],
      );
      assert.deepEqual(
        groupedBranchB.observedOnly.map((d) => d.decisionId),
        [dObservedEdit.decisionId],
      );
      assert.equal(
        groupedBranchB.verifiedConfirmed.some((d) => d.decisionId === dNoTaskId.decisionId),
        false,
        'Legacy record without taskId MUST remain strictly bound to its original branchId',
      );

      // getActiveForBranch with verifiedOnly: true returns strictly verifiedConfirmed
      const verifiedOnlyB = store.getActiveForBranch('br_0002_b', {
        taskId: 'task-visit-17',
        verifiedOnly: true,
        now: clock,
      });
      assert.deepEqual(
        verifiedOnlyB.map((d) => d.decisionId),
        [dVerifiedTask.decisionId],
      );

      // 3. Restart reload preserves every single M0-3 field byte-for-byte
      const restarted = new HumanDecisionStore({ storePath, now: () => clock });
      const reloadedTask = restarted.getDecision(dVerifiedTask.decisionId)!;
      assert.deepEqual(reloadedTask, readBack);
      assert.equal(restarted.getDecision(dOldToSupersede.decisionId)?.supersededBy, dVerifiedTask.decisionId);
      assert.equal(restarted.getDecision(dObservedEdit.decisionId)?.status, 'observed');

      // 4. Legacy v1 JSON read & upgrade round-trip (file written before M0-3 without new fields)
      const legacyPath = path.join(tmpRoot, 'legacy', 'human-decisions.json');
      fs.mkdirSync(path.dirname(legacyPath), { recursive: true, mode: 0o700 });
      const legacyPayload = {
        version: 1,
        decisions: [
          {
            decisionId: 'dec_legacy_v1',
            source: 'human_ask',
            provenance: 'human_verified',
            summary: '旧版已确认决定',
            branchId: 'br_main',
            scope: 'this_task',
            status: 'confirmed',
            createdAt: 1_760_000_000_000,
            updatedAt: 1_760_000_000_000,
          },
        ],
      };
      fs.writeFileSync(legacyPath, JSON.stringify(legacyPayload, null, 2), { mode: 0o600 });

      const upgraded = new HumanDecisionStore({ storePath: legacyPath, now: () => clock });
      const legacyRec = upgraded.getDecision('dec_legacy_v1')!;
      assert.equal(legacyRec.taskId, undefined);
      assert.equal(legacyRec.objectId, undefined);
      assert.equal(legacyRec.reason, undefined);
      // Legacy record stays bound to br_main even when querying another branch with a taskId
      assert.equal(
        upgraded.getGroupedForContext({ branchId: 'br_0002_b', taskId: 'task-visit-17' }).verifiedConfirmed.length,
        0,
      );
      assert.equal(
        upgraded.getGroupedForContext({ branchId: 'br_main', taskId: 'task-visit-17' }).verifiedConfirmed.length,
        1,
      );
      // Adding a new M0-3 record upgrades store cleanly without losing legacy record
      const addedAfterUpgrade = upgraded.recordDecision({
        source: 'human_ask',
        provenance: 'human_verified',
        summary: '升级后新增决定',
        taskId: 'task-visit-17',
        objectId: 'V17:company_b',
        reason: '升级后新增字段',
        branchId: 'br_main',
        expiresAt: clock + 60_000,
      });
      const reloadedUpgraded = new HumanDecisionStore({ storePath: legacyPath, now: () => clock });
      assert.equal(reloadedUpgraded.getDecision('dec_legacy_v1')?.summary, '旧版已确认决定');
      assert.equal(reloadedUpgraded.getDecision(addedAfterUpgrade.decisionId)?.objectId, 'V17:company_b');
      assert.equal(reloadedUpgraded.getDecision(addedAfterUpgrade.decisionId)?.reason, '升级后新增字段');

      // 5. IPC serialization round-trip (structuredClone & JSON) preserves every field verbatim
      const groupedForIpc = restarted.getGroupedForContext({
        branchId: 'br_main',
        taskId: 'task-visit-17',
        now: clock,
      });
      const viaStructuredClone = structuredClone(groupedForIpc);
      const viaJson = JSON.parse(JSON.stringify(groupedForIpc));
      assert.deepEqual(viaStructuredClone, groupedForIpc);
      assert.deepEqual(viaJson, groupedForIpc);
    });
  });
});
