import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { AgentSessionIdentity } from '@batonpass/protocol';
import {
  BatonRelayAdapterRegistry,
  BatonRelayError,
  BatonRelayStore,
} from '../src/index.js';

function withTempRelayEnv(
  fn: (ctx: { tmpRoot: string; storePath: string }) => Promise<void> | void,
): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.bp-stage6a-relay-'));
  const storePath = path.join(tmpRoot, 'state', 'baton-relays.json');
  return Promise.resolve()
    .then(() => fn({ tmpRoot, storePath }))
    .finally(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });
}

const AGENT_DSH: AgentSessionIdentity = {
  agentId: 'dsh-01',
  harness: 'dsh',
  model: 'deepseek-4-flash',
  label: 'DSH Coder',
};

const AGENT_CLAUDE: AgentSessionIdentity = {
  agentId: 'claude-01',
  harness: 'claude-code',
  model: 'claude-sonnet-4',
  label: 'Claude Reviewer',
};

const AGENT_CODEX: AgentSessionIdentity = {
  agentId: 'codex-01',
  harness: 'codex',
  model: 'gpt-5-codex',
};

describe('Stage 6A: BatonRelayStore (0o600 persistence, strict guestPath, single-winner claim & Stage 6B adapter skeleton)', () => {
  it('persists atomically with 0o600 mode, strips accidental hostPath, blocks host private paths & traversal, and fails closed on symlinks/broad mode/corrupt JSON', async () => {
    await withTempRelayEnv(({ tmpRoot, storePath }) => {
      let clock = 1_760_000_000_000;
      const store = new BatonRelayStore({ storePath, now: () => (clock += 1_000) });

      // 1. Create baton with accidental `hostPath` property on artifact -> strictly stripped!
      const created = store.createBaton({
        taskGoal: '完成 Q3 报表复核与可视化',
        handoffSummary: '已完成原始数据清洗，请 Claude 复核图表配色 Bearer sk-ant-secret123456',
        fromAgent: AGENT_DSH,
        branchId: 'br_main',
        anchorNodeId: 'node_123',
        target: { harness: 'claude-code', role: 'reviewer' },
        artifacts: [
          {
            guestPath: '/Volumes/My Shared Files/Docs/q3.xlsx',
            label: 'Q3 表格',
            kind: 'file',
            hostPath: '/Users/secretuser/Desktop/Docs/q3.xlsx',
          },
          'src/charts/summary.md',
        ],
        humanDecisions: ['采用蓝色系配色'],
        constraints: ['不修改原始数据 sheet'],
        openQuestions: ['是否需要导出 PDF？'],
        acceptanceCriteria: ['图表数据与总计行一致'],
      });

      assert.equal(created.status, 'open');
      assert.equal(created.artifacts.length, 2);
      assert.equal('hostPath' in created.artifacts[0]!, false);
      assert.equal(fs.lstatSync(storePath).mode & 0o777, 0o600);
      const onDiskRaw = fs.readFileSync(storePath, 'utf8');
      assert.equal(onDiskRaw.includes('secretuser'), false);
      assert.equal(onDiskRaw.includes('sk-ant-secret123456'), false);

      // 2. Reject host private paths, traversal, and control characters in guestPath
      for (const badPath of [
        '/Users/alice/Documents/a.txt',
        '/System/Volumes/Data/Users/alice/a.txt',
        '/home/bob/a.txt',
        '/private/var/folders/xx/a.txt',
        'C:\\Users\\alice\\a.txt',
        '/Volumes/My Shared Files/Docs/../../etc/passwd',
        'bad\0path.txt',
        'bad\npath.txt',
      ]) {
        assert.throws(
          () =>
            store.createBaton({
              taskGoal: 'test',
              handoffSummary: 'test',
              fromAgent: AGENT_DSH,
              artifacts: [badPath],
            }),
          (err: unknown) => err instanceof BatonRelayError && err.code === 'INVALID_GUEST_PATH',
          `Expected INVALID_GUEST_PATH for "${badPath}"`,
        );
      }

      // 3. Reload from disk preserves baton verbatim
      const reloaded = new BatonRelayStore({ storePath, now: () => clock });
      assert.equal(reloaded.getBaton(created.batonId)?.taskGoal, '完成 Q3 报表复核与可视化');

      // 4. Broad permissions -> fail-closed
      fs.chmodSync(storePath, 0o644);
      assert.throws(() => new BatonRelayStore({ storePath }), /broad permissions|0600/i);

      // 5. Corrupt JSON -> fail-closed
      fs.chmodSync(storePath, 0o600);
      fs.writeFileSync(storePath, '{bad-json', { mode: 0o600 });
      assert.throws(() => new BatonRelayStore({ storePath }), /Corrupted baton relay JSON/i);

      // 6. Symlink -> fail-closed
      const decoy = path.join(tmpRoot, 'decoy.json');
      fs.writeFileSync(decoy, '{"version":1,"batons":[]}', { mode: 0o600 });
      fs.unlinkSync(storePath);
      fs.symlinkSync(decoy, storePath);
      assert.throws(() => new BatonRelayStore({ storePath }), /symlink/i);
    });
  });

  it('enforces single-winner claimBaton, target harness matching, force override, claimer/creator completion, cancel, expiration, and capacity eviction', async () => {
    await withTempRelayEnv(({ storePath }) => {
      let clock = 1_760_000_000_000;
      const store = new BatonRelayStore({ storePath, maxBatons: 3, now: () => clock });

      // 1. Targeted baton for `claude-code`
      const b1 = store.createBaton({
        taskGoal: '复核 PR',
        handoffSummary: '请审查 core 模块变更',
        fromAgent: AGENT_DSH,
        target: { harness: 'claude-code' },
        ttlMs: 120_000,
      });

      // Wrong harness rejected unless force=true
      assert.throws(
        () => store.claimBaton({ batonId: b1.batonId, agent: AGENT_CODEX }),
        (err: unknown) => err instanceof BatonRelayError && err.code === 'BATON_TARGET_MISMATCH',
      );

      // Matching harness claims atomically
      const claimed = store.claimBaton({ batonId: b1.batonId, agent: AGENT_CLAUDE });
      assert.equal(claimed.status, 'claimed');
      assert.equal(claimed.claimedBy?.agentId, AGENT_CLAUDE.agentId);

      // Second concurrent/late claim MUST fail with BATON_ALREADY_CLAIMED (even with force=true!)
      assert.throws(
        () => store.claimBaton({ batonId: b1.batonId, agent: AGENT_CODEX, force: true }),
        (err: unknown) => err instanceof BatonRelayError && err.code === 'BATON_ALREADY_CLAIMED',
      );

      // Unrelated 3rd agent cannot complete or cancel
      assert.throws(
        () =>
          store.completeBaton({
            batonId: b1.batonId,
            agent: AGENT_CODEX,
            completionSummary: 'hijack',
          }),
        (err: unknown) => err instanceof BatonRelayError && err.code === 'BATON_UNAUTHORIZED',
      );
      assert.throws(
        () => store.cancelBaton({ batonId: b1.batonId, agent: AGENT_CODEX, reason: 'hijack' }),
        (err: unknown) => err instanceof BatonRelayError && err.code === 'BATON_UNAUTHORIZED',
      );

      // Claimer completes baton cleanly
      const completed = store.completeBaton({
        batonId: b1.batonId,
        agent: AGENT_CLAUDE,
        completionSummary: '复核完成，全部测试通过',
        completionArtifacts: [{ guestPath: '/Volumes/My Shared Files/Docs/review.md', kind: 'file' }],
      });
      assert.equal(completed.status, 'completed');
      assert.equal(completed.completionArtifacts?.length, 1);

      // 2. Force-override claim + cancel by creator
      const b2 = store.createBaton({
        taskGoal: '生成图标',
        handoffSummary: '需出 3 张备选图',
        fromAgent: AGENT_DSH,
        target: { harness: 'claude-code' },
        ttlMs: 120_000,
      });
      const forceClaimed = store.claimBaton({
        batonId: b2.batonId,
        agent: AGENT_CODEX,
        force: true,
      });
      assert.equal(forceClaimed.claimedBy?.agentId, AGENT_CODEX.agentId);

      const cancelled = store.cancelBaton({
        batonId: b2.batonId,
        agent: AGENT_DSH,
        reason: '需求变更，改由人类直接定稿',
      });
      assert.equal(cancelled.status, 'cancelled');

      // 3. Expiration check: advancing clock past ttlMs marks open baton expired & blocks claim
      const b3 = store.createBaton({
        taskGoal: '短时任务',
        handoffSummary: '60s 过期',
        fromAgent: AGENT_DSH,
        ttlMs: 60_000,
      });
      clock += 70_000;
      assert.equal(store.pruneExpired(), 1);
      assert.equal(store.getBaton(b3.batonId)?.status, 'expired');
      assert.throws(
        () => store.claimBaton({ batonId: b3.batonId, agent: AGENT_CLAUDE }),
        (err: unknown) => err instanceof BatonRelayError && err.code === 'BATON_NOT_OPEN',
      );

      // 4. Capacity (maxBatons=3): creating 3 new active batons evicts terminal b1/b2/b3, 4th throws RELAY_CAPACITY_EXCEEDED!
      const a1 = store.createBaton({ taskGoal: 'A1', handoffSummary: 's1', fromAgent: AGENT_DSH });
      const a2 = store.createBaton({ taskGoal: 'A2', handoffSummary: 's2', fromAgent: AGENT_DSH });
      const a3 = store.createBaton({ taskGoal: 'A3', handoffSummary: 's3', fromAgent: AGENT_DSH });
      assert.equal(store.getSummary().openCount, 3);
      assert.equal(store.listBatons({ status: 'open' }).length, 3);
      assert.ok([a1.batonId, a2.batonId, a3.batonId].every((id) => store.getBaton(id) !== null));

      assert.throws(
        () => store.createBaton({ taskGoal: 'A4', handoffSummary: 'overflow', fromAgent: AGENT_DSH }),
        (err: unknown) => err instanceof BatonRelayError && err.code === 'RELAY_CAPACITY_EXCEEDED',
      );
    });
  });

  it('provides Stage 6B BatonRelayAdapterRegistry skeleton with register/list/findByHarness/unregister', () => {
    const reg = new BatonRelayAdapterRegistry();
    assert.deepEqual(reg.list(), []);

    reg.register({
      adapterId: 'adapter-dsh',
      harness: 'dsh',
      displayName: 'DeepSeek Shell (dsh)',
      capabilities: ['cli', 'mcp'],
      defaultCommand: 'dsh',
    });
    reg.register({
      adapterId: 'adapter-claude',
      harness: 'claude-code',
      displayName: 'Claude Code',
      capabilities: ['cli', 'mcp', 'resume'],
    });

    assert.equal(reg.list().length, 2);
    assert.equal(reg.findByHarness('DSH').length, 1);
    assert.equal(reg.findByHarness('dsh')[0]?.adapterId, 'adapter-dsh');
    assert.equal(reg.unregister('adapter-dsh'), true);
    assert.equal(reg.findByHarness('dsh').length, 0);
  });
});
