import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_MAX_AUTO_CLONE_BYTES,
  DEFAULT_MAX_AUTO_CLONE_FILES,
  InMemoryStewardSecretStore,
  TreeStewardError,
  TreeStewardKernel,
  validateStewardPolicyBaseUrl,
  type EvaluateExplorationApprovalRequest,
} from '../src/tree-steward.js';

function withTempStewardEnv(
  fn: (ctx: { tmpRoot: string; stateDir: string }) => Promise<void> | void,
): Promise<void> {
  const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.bp-stage8a-steward-'));
  const stateDir = path.join(tmpRoot, 'state');
  return Promise.resolve()
    .then(() => fn({ tmpRoot, stateDir }))
    .finally(() => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });
}

function makeBaseEvalReq(
  overrides: Partial<EvaluateExplorationApprovalRequest> = {},
): EvaluateExplorationApprovalRequest {
  return {
    taskId: 'task-salon-01',
    grantId: 'grant-docs',
    grantEnabled: true,
    grantMode: 'rw',
    grantGeneration: 1,
    baseNodeId: 'node_base_1',
    premise: '探索圆桌高互动方案，预算不涨',
    harness: 'dsh',
    initiatedBy: 'agent',
    recoveryRequired: false,
    canAgentAct: true,
    floorState: 'Agent',
    vmState: 'running',
    activeSlotCount: 0,
    maxConcurrentSlots: 4,
    taskBranchCount: 0,
    maxBranchesPerTask: 8,
    taskActiveSlotCount: 0,
    sourceBytes: 128 * 1024,
    sourceFileCount: 12,
    ...overrides,
  };
}

describe('Stage 8A: TreeStewardKernel (Layer S0 Policy, Task Scopes, SSRF, Crash Recovery & Audit)', () => {
  it('enforces Codex Q1 defaults (ask_human vs legacy off), 0o600 persistence, zero plaintext API keys, and CoW fail-closed on symlink/broad mode/corrupt JSON', async () => {
    await withTempStewardEnv(async ({ tmpRoot, stateDir }) => {
      // 1. Fresh install defaults to 'ask_human'; upgrade from legacyExplorationEnabled=false preserves 'off'
      const freshKernel = new TreeStewardKernel({ stateDir: path.join(stateDir, 'fresh') });
      assert.equal(freshKernel.getPolicy().explorationApprovalMode, 'ask_human');

      const legacyOffKernel = new TreeStewardKernel({
        stateDir: path.join(stateDir, 'legacy-off'),
        legacyExplorationEnabled: false,
      });
      assert.equal(legacyOffKernel.getPolicy().explorationApprovalMode, 'off');

      // 2. SecretStore integration: API key NEVER lands in steward-config.json
      const secretStore = new InMemoryStewardSecretStore();
      const kernel = new TreeStewardKernel({ stateDir, secretStore });
      assert.equal(await kernel.hasLlmApiKey(), false);

      // Even if a caller smuggles an extra apiKey field into updatePolicy, it MUST NOT be persisted!
      const smuggled = {
        kind: 'openai_compatible' as const,
        baseUrl: 'https://api.deepseek.com/v1/',
        model: 'deepseek-chat',
        externalDataConsentGranted: true,
        apiKey: 'sk-PLAINTEXT-MUST-NEVER-BE-ON-DISK',
      };
      const updated = kernel.updatePolicy({ llmProvider: smuggled });
      assert.equal(updated.llmProvider?.baseUrl, 'https://api.deepseek.com/v1');
      assert.equal(updated.llmProvider?.hasApiKey, false);

      await kernel.setLlmApiKey('sk-real-secret-value-9999');
      assert.equal(await kernel.hasLlmApiKey(), true);
      assert.equal(await kernel.getLlmApiKey(), 'sk-real-secret-value-9999');
      assert.equal(kernel.getPolicy().llmProvider?.hasApiKey, true);

      // Verify 0o700 dir, 0o600 files, and ZERO plaintext API keys on disk
      assert.equal(fs.lstatSync(stateDir).mode & 0o777, 0o700);
      assert.equal(fs.lstatSync(kernel.getConfigPath()).mode & 0o777, 0o600);
      assert.equal(fs.lstatSync(kernel.getAuditPath()).mode & 0o777, 0o600);
      const rawConfig = fs.readFileSync(kernel.getConfigPath(), 'utf8');
      assert.equal(rawConfig.includes('sk-PLAINTEXT-MUST-NEVER-BE-ON-DISK'), false);
      assert.equal(rawConfig.includes('sk-real-secret-value-9999'), false);

      // Changing provider host resets externalDataConsentGranted to false unless explicitly re-confirmed
      const switchedHost = kernel.updatePolicy({
        llmProvider: {
          kind: 'openai_compatible',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o-mini',
        },
      });
      assert.equal(switchedHost.llmProvider?.externalDataConsentGranted, false);

      await kernel.deleteLlmApiKey();
      assert.equal(await kernel.hasLlmApiKey(), false);
      assert.equal(kernel.getPolicy().llmProvider?.hasApiKey, false);

      // Without a secretStore, setLlmApiKey fails closed
      await assert.rejects(
        () => freshKernel.setLlmApiKey('sk-123'),
        (err: unknown) => err instanceof TreeStewardError && err.code === 'SECRET_STORE_UNAVAILABLE',
      );

      // 3. CoW persist-first: replacing steward-config.json with symlink throws & leaves memory unchanged
      const decoy = path.join(tmpRoot, 'decoy.json');
      fs.writeFileSync(decoy, '{"version":1,"policy":{},"taskScopes":[]}', { mode: 0o600 });
      fs.unlinkSync(kernel.getConfigPath());
      fs.symlinkSync(decoy, kernel.getConfigPath());

      assert.throws(
        () => kernel.updatePolicy({ explorationApprovalMode: 'auto_isolated' }),
        /symlink/i,
      );
      assert.equal(kernel.getPolicy().explorationApprovalMode, 'ask_human');

      // Fail-closed on symlink, broad permissions, and corrupted JSON during load
      assert.throws(() => new TreeStewardKernel({ stateDir }), /symlink/i);
      fs.unlinkSync(kernel.getConfigPath());
      fs.writeFileSync(kernel.getConfigPath(), '{"version":1,"policy":{}}', { mode: 0o644 });
      assert.throws(() => new TreeStewardKernel({ stateDir }), /broad permissions|0600/i);
      fs.chmodSync(kernel.getConfigPath(), 0o600);
      fs.writeFileSync(kernel.getConfigPath(), '{corrupt-json', { mode: 0o600 });
      assert.throws(() => new TreeStewardKernel({ stateDir }), /Corrupted steward-config JSON/i);
    });
  });

  it('strictly validates LLM baseUrl against SSRF, private IPs, metadata hosts, IPv4-mapped IPv6, and embedded credentials', async () => {
    await withTempStewardEnv(({ stateDir }) => {
      const allowed = [
        { url: 'https://api.deepseek.com/v1', loopback: false },
        { url: 'https://generativelanguage.googleapis.com/v1beta', loopback: false },
        { url: 'http://127.0.0.1:11434/v1', loopback: true },
        { url: 'http://localhost:8080/v1', loopback: true },
        { url: 'http://[::1]:11434/v1', loopback: true },
        { url: 'https://localhost:8443', loopback: true },
      ];
      for (const item of allowed) {
        const res = validateStewardPolicyBaseUrl(item.url);
        assert.equal(res.ok, true, `Expected allowed URL "${item.url}"`);
        if (res.ok) assert.equal(res.isLoopback, item.loopback);
      }

      const blocked = [
        '',
        'ftp://api.deepseek.com/v1',
        'http://api.deepseek.com/v1', // non-loopback plaintext HTTP
        'https://user:pass@api.deepseek.com/v1',
        'https://10.0.0.1/v1',
        'https://172.16.5.4/v1',
        'https://172.31.255.254/v1',
        'https://192.168.1.10/v1',
        'https://169.254.169.254/latest/meta-data',
        'http://169.254.169.254/latest/meta-data',
        'https://metadata.google.internal/computeMetadata/v1',
        'https://100.64.0.1/v1',
        'https://198.18.0.1/v1',
        'https://0.0.0.0/v1',
        'http://127.0.0.2:8080/v1',
        'https://[::ffff:169.254.169.254]/v1',
        'https://[::ffff:10.0.0.1]/v1',
        'https://[fe80::1]/v1',
        'https://[fc00::1]/v1',
        'https://[fd12:3456::1]/v1',
        'https://[::]/v1',
      ];
      const kernel = new TreeStewardKernel({ stateDir });
      for (const badUrl of blocked) {
        const res = validateStewardPolicyBaseUrl(badUrl);
        assert.equal(res.ok, false, `Expected blocked URL "${badUrl}"`);
        assert.throws(
          () =>
            kernel.updatePolicy({
              llmProvider: { kind: 'openai_compatible', baseUrl: badUrl, model: 'test' },
            }),
          (err: unknown) => err instanceof TreeStewardError && err.code === 'INVALID_LLM_BASE_URL',
          `Expected INVALID_LLM_BASE_URL for "${badUrl}"`,
        );
      }
    });
  });

  it('enforces full Layer S0 exploration approval matrix (hard denies, Codex Q4 Reconciling/Human, rate limits, size degradation, task scopes & auto_isolated)', async () => {
    await withTempStewardEnv(({ stateDir }) => {
      let clock = 1_760_400_000_000;
      const kernel = new TreeStewardKernel({ stateDir, now: () => clock });

      // 1. Hard denies in any mode
      assert.equal(
        kernel.evaluateExplorationApproval(makeBaseEvalReq({ recoveryRequired: true })).code,
        'DENIED_RECOVERY_REQUIRED',
      );
      assert.equal(
        kernel.evaluateExplorationApproval(makeBaseEvalReq({ vmState: 'paused' })).code,
        'DENIED_VM_PAUSED',
      );
      for (const floorState of ['Human', 'TakingOver', 'Paused', 'Reconciling']) {
        const d = kernel.evaluateExplorationApproval(
          makeBaseEvalReq({ canAgentAct: false, floorState }),
        );
        assert.equal(d.verdict, 'deny');
        assert.equal(d.code, 'DENIED_FLOOR_BLOCKED');
      }
      assert.equal(
        kernel.evaluateExplorationApproval(makeBaseEvalReq({ grantEnabled: false })).code,
        'DENIED_GRANT_UNAVAILABLE',
      );
      assert.equal(
        kernel.evaluateExplorationApproval(makeBaseEvalReq({ grantMode: 'ro' })).code,
        'DENIED_GRANT_UNAVAILABLE',
      );
      assert.equal(
        kernel.evaluateExplorationApproval(makeBaseEvalReq({ premise: '   ' })).code,
        'DENIED_EMPTY_PREMISE',
      );
      assert.equal(
        kernel.evaluateExplorationApproval(makeBaseEvalReq({ taskId: '   ' })).code,
        'DENIED_EMPTY_TASK_ID',
      );

      // 2. Default 'ask_human' mode without an authorized scope -> needs_human_confirm
      const noScope = kernel.evaluateExplorationApproval(makeBaseEvalReq());
      assert.equal(noScope.verdict, 'needs_human_confirm');
      assert.equal(noScope.code, 'NEEDS_TASK_SCOPE_CONFIRM');

      // Authorize task scope bound to task-salon-01, grant-docs@gen1, node_base_1, allowedHarnesses=['dsh']
      const scope = kernel.authorizeTaskScope({
        taskId: 'task-salon-01',
        grantId: 'grant-docs',
        baseNodeId: 'node_base_1',
        grantGeneration: 1,
        allowedHarnesses: ['DSH'],
        maxSlots: 2,
        maxBranches: 3,
        ttlMs: 300_000,
      });

      // Exact match approves under ask_human!
      const okScoped = kernel.evaluateExplorationApproval(makeBaseEvalReq());
      assert.equal(okScoped.verdict, 'approve');
      assert.equal(okScoped.code, 'APPROVED_TASK_SCOPE');
      assert.equal(okScoped.matchedScopeId, scope.scopeId);

      // Wrong harness / wrong baseNodeId / wrong grantGeneration / exceeded scope quota -> needs_human_confirm!
      assert.equal(
        kernel.evaluateExplorationApproval(makeBaseEvalReq({ harness: 'codex' })).code,
        'NEEDS_TASK_SCOPE_CONFIRM',
      );
      assert.equal(
        kernel.evaluateExplorationApproval(makeBaseEvalReq({ baseNodeId: 'node_other' })).code,
        'NEEDS_TASK_SCOPE_CONFIRM',
      );
      assert.equal(
        kernel.evaluateExplorationApproval(makeBaseEvalReq({ grantGeneration: 2 })).code,
        'NEEDS_TASK_SCOPE_CONFIRM',
      );
      assert.equal(
        kernel.evaluateExplorationApproval(makeBaseEvalReq({ taskActiveSlotCount: 2 })).code,
        'NEEDS_TASK_SCOPE_CONFIRM',
      );
      assert.equal(
        kernel.evaluateExplorationApproval(makeBaseEvalReq({ taskBranchCount: 3 })).code,
        'NEEDS_TASK_SCOPE_CONFIRM',
      );

      // Directory size/file limit degrades to needs_human_confirm
      assert.equal(
        kernel.evaluateExplorationApproval(
          makeBaseEvalReq({ sourceBytes: DEFAULT_MAX_AUTO_CLONE_BYTES + 1 }),
        ).code,
        'NEEDS_SIZE_CONFIRM',
      );
      assert.equal(
        kernel.evaluateExplorationApproval(
          makeBaseEvalReq({ sourceFileCount: DEFAULT_MAX_AUTO_CLONE_FILES + 1 }),
        ).code,
        'NEEDS_SIZE_CONFIRM',
      );

      // 3. Per-harness sliding 60s rate limit (4/min default): already consumed 1 above -> 3 more pass, 5th DENIED_RATE_LIMITED!
      for (let i = 0; i < 3; i += 1) {
        clock += 1_000;
        assert.equal(kernel.evaluateExplorationApproval(makeBaseEvalReq()).verdict, 'approve');
      }
      const rateBlocked = kernel.evaluateExplorationApproval(makeBaseEvalReq());
      assert.equal(rateBlocked.verdict, 'deny');
      assert.equal(rateBlocked.code, 'DENIED_RATE_LIMITED');

      // Advance clock past 60s window -> rate limit recovers cleanly
      clock += 61_000;
      assert.equal(kernel.evaluateExplorationApproval(makeBaseEvalReq()).verdict, 'approve');

      // 4. Switch to 'auto_isolated': approves even another harness/task within hard budgets
      kernel.updatePolicy({ explorationApprovalMode: 'auto_isolated' });
      const autoOk = kernel.evaluateExplorationApproval(
        makeBaseEvalReq({ taskId: 'task-auto-02', harness: 'claude-code' }),
      );
      assert.equal(autoOk.verdict, 'approve');
      assert.equal(autoOk.code, 'APPROVED_AUTO_ISOLATED');

      // Global concurrent & task branch budgets still hard-deny in auto_isolated
      assert.equal(
        kernel.evaluateExplorationApproval(makeBaseEvalReq({ activeSlotCount: 4, maxConcurrentSlots: 4 })).code,
        'DENIED_CONCURRENT_BUDGET',
      );
      assert.equal(
        kernel.evaluateExplorationApproval(makeBaseEvalReq({ taskBranchCount: 8, maxBranchesPerTask: 8 })).code,
        'DENIED_TASK_BRANCH_BUDGET',
      );

      // 5. Switch to 'off': agent denied, host_user explicit UI action still approved
      kernel.updatePolicy({ explorationApprovalMode: 'off' });
      assert.equal(kernel.evaluateExplorationApproval(makeBaseEvalReq()).code, 'DENIED_POLICY_OFF');
      assert.equal(
        kernel.evaluateExplorationApproval(makeBaseEvalReq({ initiatedBy: 'host_user' })).code,
        'APPROVED_HOST_USER',
      );

      // 6. Grant revocation invalidates scopes & raises monotonic grantGeneration floor across restarts!
      kernel.updatePolicy({ explorationApprovalMode: 'ask_human' });
      const revokedList = kernel.revokeTaskScopesForGrant('grant-docs', 2, 'user_downgraded_to_ro');
      assert.equal(revokedList.length, 1);
      assert.equal(kernel.listActiveTaskScopes().length, 0);

      // Old grantGeneration=1 is now hard-denied as STALE_GRANT_GENERATION and cannot be re-authorized
      assert.equal(
        kernel.evaluateExplorationApproval(makeBaseEvalReq({ grantGeneration: 1 })).code,
        'DENIED_STALE_GRANT_GENERATION',
      );
      assert.throws(
        () =>
          kernel.authorizeTaskScope({
            taskId: 'task-salon-01',
            grantId: 'grant-docs',
            baseNodeId: 'node_base_1',
            grantGeneration: 1,
          }),
        (err: unknown) => err instanceof TreeStewardError && err.code === 'STALE_GRANT_GENERATION',
      );

      // Authorize fresh scope at gen=2 -> restart with resolveGrantGeneration returning 3 -> auto-revoked on startup!
      const scopeGen2 = kernel.authorizeTaskScope({
        taskId: 'task-salon-01',
        grantId: 'grant-docs',
        baseNodeId: 'node_base_1',
        grantGeneration: 2,
        ttlMs: 120_000,
      });
      assert.equal(kernel.listActiveTaskScopes().length, 1);

      const restartedSameGen = new TreeStewardKernel({
        stateDir,
        now: () => clock,
        resolveGrantGeneration: () => 2,
      });
      assert.equal(restartedSameGen.getTaskScope(scopeGen2.scopeId)?.revokedAt, undefined);

      const restartedBumpedGen = new TreeStewardKernel({
        stateDir,
        now: () => clock,
        resolveGrantGeneration: () => 3,
      });
      assert.ok(restartedBumpedGen.getTaskScope(scopeGen2.scopeId)?.revokedAt);
      assert.equal(
        restartedBumpedGen.getTaskScope(scopeGen2.scopeId)?.revokeReason,
        'grant_generation_changed_on_restart',
      );

      // Expiry auto-revokes scope when clock advances past TTL
      const shortScope = restartedBumpedGen.authorizeTaskScope({
        taskId: 'task-ttl',
        grantId: 'grant-docs',
        baseNodeId: 'node_base_1',
        grantGeneration: 3,
        ttlMs: 60_000,
      });
      clock += 65_000;
      const expired = restartedBumpedGen.revokeExpiredScopes();
      assert.equal(expired.length, 1);
      assert.equal(expired[0]?.scopeId, shortScope.scopeId);
    });
  });

  it('reconciles unterminated runs on startup (idempotent across double restart) and enforces rolling sanitized 0o600 audit log', async () => {
    await withTempStewardEnv(({ stateDir }) => {
      let clock = 1_760_500_000_000;
      const kernel = new TreeStewardKernel({
        stateDir,
        maxAuditBytes: 4_096,
        now: () => (clock += 500),
      });

      // Record unterminated runs (fusing, auditing, repairing) + terminal run (ready_for_confirm)
      for (const [id, status] of [
        ['run_fusing', 'fusing'],
        ['run_auditing', 'auditing'],
        ['run_repairing', 'repairing'],
        ['run_ready', 'ready_for_confirm'],
      ] as const) {
        kernel.recordRun({
          runId: id,
          mergeId: `m_${id}`,
          planRevision: 1,
          status,
          executor: 'channel_a_llm',
          approvedRelativePaths: ['plan.md'],
          excludedRelativePaths: ['.env'],
          callCount: 1,
          maxCalls: 4,
          startedAt: clock,
          updatedAt: clock,
          ...(status === 'fusing' ? { approvalToken: 'tok_stale_1' } : {}),
        });
      }
      assert.equal(fs.lstatSync(kernel.getRunsPath()).mode & 0o777, 0o600);

      // Restart #1: all 3 unterminated runs become 'interrupted_after_restart' with approvalToken stripped; ready_for_confirm preserved
      const restart1 = new TreeStewardKernel({
        stateDir,
        maxAuditBytes: 4_096,
        now: () => (clock += 500),
      });
      assert.equal(restart1.getStartupInterruptedRuns().length, 3);
      for (const id of ['run_fusing', 'run_auditing', 'run_repairing']) {
        const r = restart1.getRun(id)!;
        assert.equal(r.status, 'interrupted_after_restart');
        assert.equal(r.approvalToken, undefined);
        assert.match(r.error ?? '', /live workspace untouched/i);
      }
      assert.equal(restart1.getRun('run_ready')?.status, 'ready_for_confirm');
      const reconcileAuditCountAfterR1 = restart1.listAudit({ action: 'startup_reconcile' }).length;
      assert.equal(reconcileAuditCountAfterR1, 3);

      // Restart #2: idempotent -> 0 newly interrupted runs and 0 duplicate audit entries!
      const restart2 = new TreeStewardKernel({
        stateDir,
        maxAuditBytes: 4_096,
        now: () => (clock += 500),
      });
      assert.equal(restart2.getStartupInterruptedRuns().length, 0);
      assert.equal(
        restart2.listAudit({ action: 'startup_reconcile' }).length,
        reconcileAuditCountAfterR1,
      );

      // Rolling audit compaction & strict zero hostPath / zero secret scrubbing
      for (let i = 0; i < 40; i += 1) {
        restart2.recordAuditEntry({
          action: 'tree_hygiene',
          outcome: 'completed',
          summary: `Audit #${i} touched /Users/alice/secret/file.md Bearer sk-ant-secret1234567890 ${'Z'.repeat(80)}`,
          reason: `Reason /home/bob/private ${'R'.repeat(60)}`,
        });
      }
      const auditStat = fs.lstatSync(restart2.getAuditPath());
      assert.equal(auditStat.mode & 0o777, 0o600);
      assert.ok(auditStat.size <= 4_096, `Expected compacted audit <= 4096 bytes, got ${auditStat.size}`);
      const auditRaw = fs.readFileSync(restart2.getAuditPath(), 'utf8');
      assert.equal(auditRaw.includes('/Users/alice'), false);
      assert.equal(auditRaw.includes('/home/bob'), false);
      assert.equal(auditRaw.includes('sk-ant-secret1234567890'), false);

      // Public snapshot exposes sanitized view cleanly
      const snap = restart2.getPublicSnapshot();
      assert.equal(snap.activeRun?.runId, 'run_ready');
      assert.ok(snap.recentAudit.length > 0);
      assert.deepEqual(structuredClone(snap), snap);
    });
  });
});
