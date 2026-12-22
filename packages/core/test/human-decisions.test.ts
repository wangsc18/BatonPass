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
});
