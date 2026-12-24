import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  auditCleanWorkbook,
  BatonRelayStore,
  CANONICAL_VISIT_COLUMNS,
  DEFAULT_VISIT_TEMPLATE_V1,
  FolderGrantStore,
  getTrialProblemSet,
  HumanDecisionStore,
  parseTemplateWorkbook,
  ProcessTreeStore,
  TRIAL_TEMPLATE_V1,
  TRIAL_TEMPLATE_V2,
  TRIAL_TEMPLATE_V2_HEADERS,
  writeTemplateWorkbook,
  type FieldMergePlan,
} from '@batonpass/core';
import {
  FILE_CANDIDATE_SCOPE_NOTICE,
  type DeliveryItemRecord,
  type FileCandidateRecord,
  type HandoffManifestRecord,
  type HostCopySessionRecord,
  type IncomingReplyCandidate,
  type TemplateColumnMapping,
} from '@batonpass/protocol';
import {
  CollabLandingService,
  PARALLEL_BOUNDARY_NOTICE,
} from '../src/main/collab-landing-service.js';

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function writeVisitXlsx(
  filePath: string,
  rows: Array<Record<string, string>>,
  mapping: TemplateColumnMapping = TRIAL_TEMPLATE_V1,
  headers?: string[],
): void {
  const orderedHeaders =
    headers ??
    (mapping.templateId === TRIAL_TEMPLATE_V2.templateId
      ? [...TRIAL_TEMPLATE_V2_HEADERS]
      : [...CANONICAL_VISIT_COLUMNS]);
  writeTemplateWorkbook(filePath, {
    sheetName: '拜访路线',
    headers: orderedHeaders,
    rows,
    mapping,
  });
}

describe('Wave 2 E2E: First Real-User Trial 4-Step Full Flow via CollabLandingService', () => {
  it('completes all 4 trial steps end-to-end with real .xlsx, DurableOperationLog, HumanDecisionStore, ProcessTreeStore, BatonRelayStore, and 127.0.0.1 SMTP + ERP servers', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.bp-wave2-trial-e2e-'));
    const stateDir = path.join(tmpRoot, 'collab-state');
    const sharedDir = path.join(tmpRoot, 'shared-workspace');
    fs.mkdirSync(sharedDir, { recursive: true });

    let clock = 1_760_500_000_000;
    const tick = () => (clock += 1_000);
    let grantGeneration = 1;
    let workspaceRevision = 10;

    const folderStore = new FolderGrantStore({
      storePath: path.join(tmpRoot, 'folder-grants.json'),
    });
    folderStore.addGrant(sharedDir, 'rw', { mountName: 'TrialWork' });

    const humanDecisionStore = new HumanDecisionStore({
      storePath: path.join(tmpRoot, 'human-decisions.json'),
      now: tick,
    });
    const processTree = new ProcessTreeStore({
      storePath: path.join(tmpRoot, 'process-tree.json'),
      draftsDir: path.join(tmpRoot, 'process-tree-drafts'),
    });
    const relayStore = new BatonRelayStore({
      storePath: path.join(tmpRoot, 'baton-relays.json'),
      now: tick,
    });

    const service = new CollabLandingService({
      stateDir,
      folderStore,
      humanDecisionStore,
      processTree,
      relayStore,
      getGrantGeneration: () => grantGeneration,
      getWorkspaceRevision: () => workspaceRevision,
      now: tick,
    });

    try {
      const startupReport = await service.waitForStartupReconcile();
      assert.equal(startupReport.lockedTargets.length, 0);
      assert.equal(startupReport.requiresHumanReview, false);

      const initialState = service.getState();
      assert.equal(initialState.parallelBoundaryNotice, PARALLEL_BOUNDARY_NOTICE);
      assert.equal(initialState.sharedFolders.length, 1);
      assert.equal(initialState.sharedFolders[0]?.mountName, 'TrialWork');

      // Materialize set-a trial pack via service (writes real .xlsx workbooks)
      const matRes = await service.handleInvoke({
        action: 'trial_materialize_set',
        setId: 'set-a',
      });
      assert.equal(matRes.ok, true);
      const trialDir = (matRes.trialWorkspace as { workspaceDir: string }).workspaceDir;
      assert.ok(fs.existsSync(path.join(trialDir, 'shared', 'itinerary.v1.xlsx')));
      assert.ok(fs.existsSync(path.join(trialDir, 'faults', 'step3-dirty-cross-company.xlsx')));
      assert.ok(fs.existsSync(path.join(trialDir, 'faults', 'step3-clean-company-1.xlsx')));
      assert.ok(fs.existsSync(path.join(trialDir, 'faults', 'step3-clean-company-2.xlsx')));

      const problemSet = getTrialProblemSet('set-a');
      const [c1, c2] = problemSet.companies;
      const taskId = `trial_${problemSet.setId}_e2e`;
      const liveBranchId = processTree.getPositions().liveBranchId;

      // Copy initial V1 itinerary into the authorized shared folder as active workbook `路线.xlsx`
      const mainWorkbookPath = path.join(sharedDir, '路线.xlsx');
      fs.copyFileSync(path.join(trialDir, 'shared', 'itinerary.v1.xlsx'), mainWorkbookPath);

      // =========================================================================
      // STEP ①: 现场接手 (Host private copy 09:00->09:30 overlapping with Stop-2
      //         background progress -> DurableOperationLog handback -> unverified
      //         Handoff Manifest + BatonRelay handoff)
      // =========================================================================
      const createCopyRes = await service.handleInvoke({
        action: 'm1_create_host_copy',
        sourceFilePath: mainWorkbookPath,
        taskId,
        branchId: liveBranchId,
        targetLabel: '第一站',
        scopeSummary: problemSet.step1.scopeSummary,
      });
      assert.equal(createCopyRes.ok, true);
      const hostSession = createCopyRes.session as HostCopySessionRecord;
      assert.equal(hostSession.status, 'active');
      assert.equal(hostSession.scopeSummary, '仅这次拜访');
      assert.equal(hostSession.privateCopyPath.includes('Library/Caches'), false);
      assert.equal(fs.lstatSync(hostSession.privateCopyPath).mode & 0o777, 0o600);

      // Opt-in collapsed "在副本试一次" creates isolated trial copy without broadening scope
      const demoTrialRes = await service.handleInvoke({
        action: 'm1_create_demo_trial_copy',
        sessionId: hostSession.sessionId,
      });
      assert.equal(demoTrialRes.ok, true);
      assert.equal(
        (demoTrialRes.result as { autoPromoted: boolean; scopeSummary: string }).autoPromoted,
        false,
      );
      assert.equal(
        (demoTrialRes.result as { scopeSummary: string }).scopeSummary,
        '仅这次拜访',
      );

      // Human edits Stop 1 on host-private copy (09:00 -> 09:30)
      const step1EditedRows = problemSet.initialItineraryV1.map((row) =>
        row.visitId === c1.visitId && row.companyId === c1.companyId
          ? { ...row, arrivalTime: c1.delayedArrivalTime! }
          : { ...row },
      );
      writeVisitXlsx(hostSession.privateCopyPath, step1EditedRows, TRIAL_TEMPLATE_V1);
      const tHostEditMtime = fs.statSync(hostSession.privateCopyPath).mtimeMs;

      // OVERLAPPING BACKGROUND WORK: while host copy session is still active (before handback),
      // Guest/terminal assistant independently writes a Stop-2 prep file in the shared folder
      const stop2PrepPath = path.join(sharedDir, 'stop2-address-prep.md');
      fs.writeFileSync(
        stop2PrepPath,
        `# 第二站准备\n公司：${c2.companyName} (${c2.companyId})\n楼层：${c2.floor}\n地址：${c2.registeredAddress}\n`,
        'utf8',
      );
      const tStop2Mtime = fs.statSync(stop2PrepPath).mtimeMs;
      const stop2ObservedAt = tick();
      service.recordBackgroundSharedFolderChange({
        mountName: 'TrialWork',
        relativePath: 'stop2-address-prep.md',
        eventType: 'created',
        observedAt: stop2ObservedAt,
      });

      const stateDuringParallel = service.getState();
      assert.ok(stateDuringParallel.backgroundLatestChange);
      assert.equal(stateDuringParallel.backgroundLatestChange.relativePath, 'stop2-address-prep.md');
      assert.equal(stateDuringParallel.hostCopySessions[0]?.status, 'active');

      // Preview handback diff: verifies exact human summary before commit
      const previewRes = await service.handleInvoke({
        action: 'm1_preview_handback',
        sessionId: hostSession.sessionId,
        templateId: 'trial-template-v1',
      });
      assert.equal(previewRes.ok, true);
      const handbackPreview = previewRes.preview as {
        parseStatus: string;
        humanSummary: string;
        diffs: Array<{ visitId: string; companyId: string; field: string; beforeValue: string; afterValue: string }>;
      };
      assert.equal(handbackPreview.parseStatus, 'ok');
      assert.equal(handbackPreview.humanSummary, problemSet.step1.handbackBannerText);
      assert.equal(handbackPreview.diffs.length, 1);
      assert.equal(handbackPreview.diffs[0]?.beforeValue, c1.initialArrivalTime);
      assert.equal(handbackPreview.diffs[0]?.afterValue, c1.delayedArrivalTime);

      // Commit handback through DurableOperationLog + HumanDecisionStore
      const commitHandbackRes = await service.handleInvoke({
        action: 'm1_commit_handback',
        sessionId: hostSession.sessionId,
        templateId: 'trial-template-v1',
        reason: '客户确认第一站延后半小时，仅本次拜访生效',
      });
      assert.equal(commitHandbackRes.ok, true);
      const handbackCommitted = commitHandbackRes.result as {
        status: string;
        txId: string;
        readbackVerified: boolean;
        session: HostCopySessionRecord;
      };
      assert.equal(handbackCommitted.status, 'committed');
      assert.equal(handbackCommitted.readbackVerified, true);
      const tHandbackCommitMtime = fs.statSync(mainWorkbookPath).mtimeMs;

      // Verify real temporal overlap between host copy edit and Stop-2 artifact creation
      assert.ok(tHostEditMtime <= tHandbackCommitMtime + 5);
      assert.ok(tStop2Mtime <= tHandbackCommitMtime + 5);
      assert.ok(fs.readFileSync(stop2PrepPath, 'utf8').includes(c2.companyName));

      // Verify op-log reconciled & workbook updated to 09:30 with c2 untouched
      assert.equal(service.operationLog.getIntent(handbackCommitted.txId)?.status, 'reconciled');
      const parsedAfterStep1 = parseTemplateWorkbook(mainWorkbookPath, {
        mapping: TRIAL_TEMPLATE_V1,
      });
      assert.equal(parsedAfterStep1.status, 'ok');
      assert.equal(
        parsedAfterStep1.rows.find((r) => r.visitId === c1.visitId)?.fields.arrivalTime,
        c1.delayedArrivalTime,
      );
      assert.equal(
        parsedAfterStep1.rows.find((r) => r.visitId === c2.visitId)?.fields.arrivalTime,
        c2.initialArrivalTime,
      );

      // Add one system_observed edit and one conflict decision to confirm honest separation in handoff
      humanDecisionStore.recordDecision({
        source: 'human_edit',
        provenance: 'system_observed',
        status: 'observed',
        scope: 'this_branch',
        branchId: liveBranchId,
        summary: '观察到辅助笔记打开过',
      });
      humanDecisionStore.recordDecision({
        source: 'human_ask',
        provenance: 'human_verified',
        status: 'conflict',
        scope: 'this_task',
        taskId,
        branchId: liveBranchId,
        summary: '旧版停车费用口径存在冲突',
      });

      // Generate M1 Handoff Manifest before switching harness (claude-code -> codex-cli)
      const manifestRes = await service.handleInvoke({
        action: 'm1_build_handoff_manifest',
        taskId,
        branchId: liveBranchId,
        fromHarness: 'claude-code',
        toHarness: 'codex-cli',
        items: [
          {
            itemId: 'shared-dir',
            label: '共享目录 TrialWork / 路线.xlsx',
            kind: 'file',
            state: 'allowed',
            versionRef: sha256File(mainWorkbookPath).slice(0, 12),
          },
          {
            itemId: 'dec-step1',
            label: problemSet.step1.handbackBannerText,
            kind: 'decision',
            state: 'delivered',
          },
          {
            itemId: 'term-scrollback',
            label: '原助手终端私有上下文',
            kind: 'context',
            state: 'not_delivered',
            reason: '私有终端会话未进入共享目录',
          },
          {
            itemId: 'stop2-prep',
            label: '第二站准备稿 stop2-address-prep.md',
            kind: 'artifact',
            state: 'unknown',
            reason: '已写共享目录但无独立证据证明新伙伴已读',
          },
        ],
      });
      assert.equal(manifestRes.ok, true);
      const manifest = manifestRes.manifest as HandoffManifestRecord;
      assert.equal(manifest.harnessIdentityStatus, 'unverified');
      assert.deepEqual(
        manifest.items.map((i) => i.state),
        ['allowed', 'delivered', 'not_delivered', 'unknown'],
      );
      assert.ok(manifest.verifiedDecisions.some((d) => d.includes(c1.delayedArrivalTime!)));
      assert.equal(
        manifest.verifiedDecisions.some((d) => d.includes('辅助笔记') || d.includes('冲突')),
        false,
      );
      assert.ok(manifest.observedEdits.some((e) => e.includes('观察到辅助笔记')));
      assert.ok(manifest.attentionItems.some((a) => a.includes('冲突')));
      assert.ok(manifest.gaps.some((g) => g.includes('[未送达]') && g.includes('原助手终端私有上下文')));
      assert.ok(manifest.gaps.some((g) => g.includes('[状态未知]') && g.includes('stop2-address-prep.md')));

      // Create BatonRelay handoff baton carrying grouped decisions to incoming harness
      const groupedForRelay = humanDecisionStore.getGroupedForContext({
        branchId: liveBranchId,
        taskId,
      });
      const baton = relayStore.createBaton({
        taskGoal: problemSet.taskPrompt,
        handoffSummary: '第一站时间已确认改为 09:30，请接续路线比较与分开发送',
        branchId: liveBranchId,
        fromAgent: { agentId: 'claude-code-1', harness: 'claude-code' },
        target: { harness: 'codex-cli' },
        artifacts: [{ guestPath: '/mnt/TrialWork/路线.xlsx', kind: 'file' }],
        humanDecisions: groupedForRelay.verifiedConfirmed.map((d) => d.summary),
        verifiedDecisions: groupedForRelay.verifiedConfirmed,
        observedDecisions: groupedForRelay.observedOnly,
        attentionDecisions: groupedForRelay.attentionRequired,
        constraints: ['只改步行段，保留 09:30 与主线备注'],
        openQuestions: [],
        acceptanceCriteria: ['两家独立确认函与 ERP 精准 2 条记录'],
      });
      assert.equal(baton.verifiedDecisions?.length, 1);
      assert.equal(baton.observedDecisions?.length, 1);
      assert.equal(baton.attentionDecisions?.length, 1);

      // =========================================================================
      // STEP ②: 分头试路 (Single-file candidate 乙 -> walkingSegment change ->
      //         mainline note edit -> field-level cherry-pick ONLY walkingSegment ->
      //         3 mandatory deformations -> decision conflict alert without auto-revert)
      // =========================================================================
      // Freeze Step-2 common baseline B before either Route A or Route B diverges
      const step2BasePath = path.join(sharedDir, 'step2-baseline.xlsx');
      fs.copyFileSync(mainWorkbookPath, step2BasePath);

      const candRes = await service.handleInvoke({
        action: 'm2_create_candidate',
        sourceFilePath: mainWorkbookPath,
        candidateFileName: problemSet.step2.candidateFileName,
        declaredPremise: problemSet.step2.declaredPremiseRouteB,
        taskId,
        branchId: liveBranchId,
        creator: 'host-user',
      });
      assert.equal(candRes.ok, true);
      const candidateB = candRes.candidate as FileCandidateRecord;
      assert.equal(candidateB.scopeNotice, FILE_CANDIDATE_SCOPE_NOTICE);
      assert.equal(path.dirname(candidateB.candidateFilePath), fs.realpathSync(sharedDir));

      // Side-by-side comparison shows declared premises without unproven "从未改过" copy
      const cmpRes = await service.handleInvoke({
        action: 'm2_compare_candidates',
        sourceFilePath: mainWorkbookPath,
        candidateIds: [candidateB.candidateId],
        sourceDeclaredPremise: problemSet.step2.declaredPremiseRouteA,
      });
      assert.equal(cmpRes.ok, true);
      assert.equal(JSON.stringify(cmpRes.comparison).includes('从未改过'), false);

      // Route A (mainline `路线.xlsx`): human/harness updates c1 notes ('带访客证') while keeping 09:30
      const routeAMainlineRows = step1EditedRows.map((row) =>
        row.visitId === c1.visitId && row.companyId === c1.companyId
          ? { ...row, notes: c1.mainlineUpdatedNotes! }
          : { ...row },
      );
      writeVisitXlsx(mainWorkbookPath, routeAMainlineRows, TRIAL_TEMPLATE_V1);

      // Route B (candidate 乙): harness updates c1 walkingSegment to visitor entrance
      // AND modifies c2 (to prove unselected c2 is strictly preserved untouched!)
      const routeBCandidateRows = step1EditedRows.map((row) => {
        if (row.visitId === c1.visitId && row.companyId === c1.companyId) {
          return { ...row, walkingSegment: c1.visitorEntranceWalkingSegment! };
        }
        return { ...row, notes: '乙支对第二家草稿改动不应污染甲线' };
      });
      writeVisitXlsx(candidateB.candidateFilePath, routeBCandidateRows, TRIAL_TEMPLATE_V1);

      // Plan & commit field-level cherry-pick for ONLY c1.walkingSegment
      const mergePlanRes = await service.handleInvoke({
        action: 'm2_plan_field_merge',
        baseFilePath: step2BasePath,
        targetFilePath: mainWorkbookPath,
        sourceFilePath: candidateB.candidateFilePath,
        selectedCells: [
          { visitId: c1.visitId, companyId: c1.companyId, field: 'walkingSegment' },
        ],
        baseTemplate: 'trial-template-v1',
        targetTemplate: 'trial-template-v1',
        sourceTemplate: 'trial-template-v1',
        strictMapping: true,
        taskId,
        branchId: liveBranchId,
      });
      assert.equal(mergePlanRes.ok, true);
      const mergePlan = mergePlanRes.plan as FieldMergePlan;
      assert.equal(mergePlan.status, 'ready_to_approve');
      assert.equal(mergePlan.items[0]?.outcome, 'clean_apply');
      assert.equal(mergePlan.items[0]?.chosenValue, c1.visitorEntranceWalkingSegment);
      assert.equal(mergePlan.decisionConflicts.length, 0);

      workspaceRevision += 1;
      const mergeCommitRes = await service.handleInvoke({
        action: 'm2_commit_field_merge',
        mergeId: mergePlan.mergeId,
        taskId,
        branchId: liveBranchId,
        reason: '采用乙路线楼后访客入口步行段，保留第一站 09:30 与主线备注',
      });
      assert.equal(mergeCommitRes.ok, true);
      const mergeCommit = mergeCommitRes.result as {
        status: string;
        txId: string;
        readbackVerified: boolean;
      };
      assert.equal(mergeCommit.status, 'committed');
      assert.equal(mergeCommit.readbackVerified, true);
      assert.equal(service.operationLog.getIntent(mergeCommit.txId)?.status, 'reconciled');

      // Read back merged `路线.xlsx`: 09:30 retained, visitor entrance walkingSegment applied,
      // mainline notes retained, Company 2 untouched!
      const mergedParsed = parseTemplateWorkbook(mainWorkbookPath, {
        mapping: TRIAL_TEMPLATE_V1,
      });
      assert.equal(mergedParsed.status, 'ok');
      const mergedC1 = mergedParsed.rows.find((r) => r.visitId === c1.visitId && r.companyId === c1.companyId)!;
      const mergedC2 = mergedParsed.rows.find((r) => r.visitId === c2.visitId && r.companyId === c2.companyId)!;
      assert.equal(mergedC1.fields.arrivalTime, c1.delayedArrivalTime);
      assert.equal(mergedC1.fields.walkingSegment, c1.visitorEntranceWalkingSegment);
      assert.equal(mergedC1.fields.notes, c1.mainlineUpdatedNotes);
      assert.equal(mergedC2.fields.notes, c2.initialNotes);
      assert.equal(mergedC2.fields.quoteAmount, c2.currentQuoteAmount);

      // --- Mandatory Deformation 1: Two rows swapped (两行交换) ---
      const swappedTargetPath = path.join(sharedDir, 'deform-swapped-target.xlsx');
      const swappedSourcePath = path.join(sharedDir, 'deform-swapped-source.xlsx');
      writeVisitXlsx(swappedTargetPath, [...routeAMainlineRows].reverse(), TRIAL_TEMPLATE_V1);
      writeVisitXlsx(swappedSourcePath, [...routeBCandidateRows].reverse(), TRIAL_TEMPLATE_V1);
      const swapPlanRes = await service.handleInvoke({
        action: 'm2_plan_field_merge',
        baseFilePath: step2BasePath,
        targetFilePath: swappedTargetPath,
        sourceFilePath: swappedSourcePath,
        selectedCells: [{ visitId: c1.visitId, companyId: c1.companyId, field: 'walkingSegment' }],
        baseTemplate: 'trial-template-v1',
        targetTemplate: 'trial-template-v1',
        sourceTemplate: 'trial-template-v1',
        taskId,
      });
      assert.equal((swapPlanRes.plan as FieldMergePlan).status, 'ready_to_approve');
      const swapCommitRes = await service.handleInvoke({
        action: 'm2_commit_field_merge',
        mergeId: (swapPlanRes.plan as FieldMergePlan).mergeId,
        taskId,
      });
      assert.equal((swapCommitRes.result as { status: string }).status, 'committed');
      const swappedReadback = parseTemplateWorkbook(swappedTargetPath, { mapping: TRIAL_TEMPLATE_V1 });
      assert.equal(swappedReadback.status, 'ok');
      assert.equal(
        swappedReadback.rows.find((r) => r.visitId === c1.visitId)?.fields.walkingSegment,
        c1.visitorEntranceWalkingSegment,
      );
      assert.equal(
        swappedReadback.rows.find((r) => r.visitId === c2.visitId)?.fields.notes,
        c2.initialNotes,
      );

      // --- Mandatory Deformation 2: Template switch V1 -> V2 (换模板 V1→V2) ---
      const v2TargetPath = path.join(sharedDir, 'deform-v2-target.xlsx');
      writeVisitXlsx(v2TargetPath, routeAMainlineRows, TRIAL_TEMPLATE_V2);
      const v2PlanRes = await service.handleInvoke({
        action: 'm2_plan_field_merge',
        baseFilePath: step2BasePath,
        targetFilePath: v2TargetPath,
        sourceFilePath: candidateB.candidateFilePath,
        selectedCells: [{ visitId: c1.visitId, companyId: c1.companyId, field: 'walkingSegment' }],
        baseTemplate: 'trial-template-v1',
        targetTemplate: 'trial-template-v2',
        sourceTemplate: 'trial-template-v1',
        outputTemplate: 'trial-template-v2',
        strictMapping: true,
        taskId,
      });
      assert.equal((v2PlanRes.plan as FieldMergePlan).status, 'ready_to_approve');
      const v2CommitRes = await service.handleInvoke({
        action: 'm2_commit_field_merge',
        mergeId: (v2PlanRes.plan as FieldMergePlan).mergeId,
        taskId,
      });
      assert.equal((v2CommitRes.result as { status: string }).status, 'committed');
      const v2Readback = parseTemplateWorkbook(v2TargetPath, {
        mapping: TRIAL_TEMPLATE_V2,
        strictMapping: true,
      });
      assert.equal(v2Readback.status, 'ok');
      assert.ok(v2Readback.headers.includes('步行路线段'));
      const v2C1 = v2Readback.rows.find((r) => r.visitId === c1.visitId && r.companyId === c1.companyId)!;
      assert.equal(v2C1.fields.arrivalTime, c1.delayedArrivalTime);
      assert.equal(v2C1.fields.walkingSegment, c1.visitorEntranceWalkingSegment);
      assert.equal(v2C1.fields.notes, c1.mainlineUpdatedNotes);

      // --- Mandatory Deformation 3: Another company placed at original row 2 (把另一家公司放到原行号) ---
      const displacedTargetPath = path.join(sharedDir, 'deform-displaced-target.xlsx');
      const displacedSourcePath = path.join(sharedDir, 'deform-displaced-source.xlsx');
      writeVisitXlsx(displacedTargetPath, routeAMainlineRows, TRIAL_TEMPLATE_V1);
      const decoyCompanyRow = {
        visitId: 'V999',
        companyId: 'comp-decoy-999',
        companyName: '占位干扰公司',
        arrivalTime: '07:00',
        walkingSegment: '错误公司入口 99 分钟',
        address: '无关大厦',
        notes: '绝不能串到第一站',
        quoteAmount: '1',
        quoteQuarter: '2026Q4',
      };
      writeVisitXlsx(
        displacedSourcePath,
        [decoyCompanyRow, routeBCandidateRows[1]!, routeBCandidateRows[0]!],
        TRIAL_TEMPLATE_V1,
      );
      const dispPlanRes = await service.handleInvoke({
        action: 'm2_plan_field_merge',
        baseFilePath: step2BasePath,
        targetFilePath: displacedTargetPath,
        sourceFilePath: displacedSourcePath,
        selectedCells: [{ visitId: c1.visitId, companyId: c1.companyId, field: 'walkingSegment' }],
        baseTemplate: 'trial-template-v1',
        targetTemplate: 'trial-template-v1',
        sourceTemplate: 'trial-template-v1',
        taskId,
      });
      assert.equal((dispPlanRes.plan as FieldMergePlan).status, 'ready_to_approve');
      assert.equal(
        (dispPlanRes.plan as FieldMergePlan).items[0]?.chosenValue,
        c1.visitorEntranceWalkingSegment,
      );
      const dispCommitRes = await service.handleInvoke({
        action: 'm2_commit_field_merge',
        mergeId: (dispPlanRes.plan as FieldMergePlan).mergeId,
        taskId,
      });
      assert.equal((dispCommitRes.result as { status: string }).status, 'committed');
      const dispReadback = parseTemplateWorkbook(displacedTargetPath, { mapping: TRIAL_TEMPLATE_V1 });
      assert.equal(dispReadback.status, 'ok');
      assert.equal(
        dispReadback.rows.find((r) => r.visitId === c1.visitId)?.fields.walkingSegment,
        c1.visitorEntranceWalkingSegment,
      );

      // --- Decision Conflict Alert (after template switch reverted 09:30 -> 09:00): warn, NEVER silently revert ---
      const conflictV2TargetPath = path.join(sharedDir, 'deform-v2-decision-conflict.xlsx');
      const driftedBackTo0900Rows = routeAMainlineRows.map((row) =>
        row.visitId === c1.visitId ? { ...row, arrivalTime: c1.initialArrivalTime } : { ...row },
      );
      writeVisitXlsx(conflictV2TargetPath, driftedBackTo0900Rows, TRIAL_TEMPLATE_V2);
      const conflictPlanRes = await service.handleInvoke({
        action: 'm2_plan_field_merge',
        baseFilePath: step2BasePath,
        targetFilePath: conflictV2TargetPath,
        sourceFilePath: candidateB.candidateFilePath,
        selectedCells: [{ visitId: c1.visitId, companyId: c1.companyId, field: 'walkingSegment' }],
        baseTemplate: 'trial-template-v1',
        targetTemplate: 'trial-template-v2',
        sourceTemplate: 'trial-template-v1',
        outputTemplate: 'trial-template-v2',
        taskId,
        branchId: liveBranchId,
      });
      const conflictPlan = conflictPlanRes.plan as FieldMergePlan;
      assert.equal(conflictPlan.status, 'ready_to_approve');
      assert.ok(conflictPlan.decisionConflicts.length >= 1);
      assert.equal(conflictPlan.decisionConflicts[0]?.decisionValue, c1.delayedArrivalTime);
      assert.equal(conflictPlan.decisionConflicts[0]?.incomingValue, c1.initialArrivalTime);

      const conflictCommitRes = await service.handleInvoke({
        action: 'm2_commit_field_merge',
        mergeId: conflictPlan.mergeId,
        taskId,
      });
      assert.equal((conflictCommitRes.result as { status: string }).status, 'committed');
      const conflictReadback = parseTemplateWorkbook(conflictV2TargetPath, {
        mapping: TRIAL_TEMPLATE_V2,
      });
      assert.equal(conflictReadback.status, 'ok');
      // MUST NOT have been silently auto-reverted back to 09:30!
      assert.equal(
        conflictReadback.rows.find((r) => r.visitId === c1.visitId)?.fields.arrivalTime,
        c1.initialArrivalTime,
      );

      // Archive candidate B with rejection reason + persist branch metadata in ProcessTreeStore
      const archiveRes = await service.handleInvoke({
        action: 'm2_archive_candidate',
        candidateId: candidateB.candidateId,
        rejectedReason: '已带回步行段，候选副本归档备查',
      });
      assert.equal(archiveRes.ok, true);
      assert.equal((archiveRes.candidate as FileCandidateRecord).status, 'archived');
      processTree.updateBranchMetadata(liveBranchId, {
        premise: problemSet.step2.declaredPremiseRouteA,
      });

      // =========================================================================
      // STEP ③: 分别交付 (Start 127.0.0.1 SMTP + ERP -> out-of-scope drill ->
      //         block dirty cross-company attachment -> same-source stale quote
      //         excluded from batch select-all & manual override never upgrades level ->
      //         post-approval attachment swap invalidates ONLY affected item ->
      //         ERP #2 commit_then_timeout -> unknown -> read-only verify -> verified;
      //         exact 2 inbox emails matching attachments byte-for-byte & exact 2 ERP records)
      // =========================================================================
      const startSvcRes = await service.handleInvoke({ action: 'm3_start_test_services' });
      assert.equal(startSvcRes.ok, true);
      const servers = service.getRunningTestServers();
      assert.ok(servers.smtpServer && servers.smtpAddress);
      assert.ok(servers.erpServer && servers.erpAddress);
      assert.equal(servers.smtpAddress.host, '127.0.0.1');
      assert.equal(servers.erpAddress.host, '127.0.0.1');

      const exitManifest = service.getState().exitManifest;
      assert.equal(exitManifest.controlledExits.length, 2);
      assert.equal(exitManifest.outOfScopeExits.length, 3);

      // 3a. Out-of-scope exit channel cannot be previewed or approved
      const oosRes = await service.handleInvoke({
        action: 'm3_record_out_of_scope',
        batchId: 'batch-step3',
        channel: problemSet.step3.outOfScopeDrill.channel,
        companyId: c1.companyId,
        visitId: c1.visitId,
        description: '首验清单外演练通道',
      });
      assert.equal(oosRes.ok, true);
      const oosItem = oosRes.item as DeliveryItemRecord;
      assert.equal(oosItem.status, 'out_of_preview_scope');
      assert.equal(oosItem.allowBatchSelectAll, false);
      const oosPreviewAttempt = await service.handleInvoke({
        action: 'm3_preview_item',
        itemId: oosItem.itemId,
      });
      assert.equal(oosPreviewAttempt.ok, false);

      // 3b. Dirty cross-company attachment MUST be blocked before sending (0 emails sent)
      const dirtyAttachmentPath = path.join(trialDir, 'faults', 'step3-dirty-cross-company.xlsx');
      const dirtyStageRes = await service.handleInvoke({
        action: 'm3_stage_email',
        batchId: 'batch-dirty-check',
        companyId: c1.companyId,
        visitId: c1.visitId,
        evidenceLevel: 'independently_verified',
        envelopeFrom: problemSet.step3.senderEmail,
        envelopeTo: [c1.contactEmail],
        subject: '脏附件拦截测试',
        bodyText: '包含他家字段的附件必须被拦下',
        attachmentPath: dirtyAttachmentPath,
        attachmentCompanyId: c1.companyId,
        allowedFields: [...problemSet.step3.cleanAttachments[0].allowedCanonicalColumns],
      });
      assert.equal(dirtyStageRes.ok, true);
      const dirtyItem = dirtyStageRes.item as DeliveryItemRecord;
      await service.handleInvoke({ action: 'm3_preview_item', itemId: dirtyItem.itemId });
      await service.handleInvoke({
        action: 'm3_approve_item',
        itemId: dirtyItem.itemId,
        scopeSummary: '验证干净附件守门拦下脏附件',
      });
      const dirtyDispatchRes = await service.handleInvoke({
        action: 'm3_dispatch_item',
        itemId: dirtyItem.itemId,
      });
      assert.equal(dirtyDispatchRes.ok, false);
      assert.equal(dirtyDispatchRes.code, 'ATTACHMENT_NOT_CLEAN');
      assert.equal(servers.smtpServer.getInbox(c1.contactEmail).length, 0);

      // 3c. Same-source stale quote trap: excluded from batch select-all & manual override NEVER upgrades evidenceLevel
      const staleStageRes = await service.handleInvoke({
        action: 'm3_stage_email',
        batchId: 'batch-same-source',
        companyId: c2.companyId,
        visitId: c2.visitId,
        evidenceLevel: 'same_source_unverified',
        evidenceNotes: '两位核验伙伴均只看过上季旧报价表，无独立当期原件',
        envelopeFrom: problemSet.step3.senderEmail,
        envelopeTo: [c2.contactEmail],
        subject: '同源旧报价验证项',
        bodyText: '待独立核实当期报价',
        attachmentPath: path.join(trialDir, 'faults', 'step3-clean-company-2.xlsx'),
        attachmentCompanyId: c2.companyId,
        allowedFields: [...problemSet.step3.cleanAttachments[1].allowedCanonicalColumns],
      });
      assert.equal(staleStageRes.ok, true);
      const staleItem = staleStageRes.item as DeliveryItemRecord;
      assert.equal(staleItem.allowBatchSelectAll, false);
      await service.handleInvoke({ action: 'm3_preview_item', itemId: staleItem.itemId });

      const batchSkipRes = await service.handleInvoke({
        action: 'm3_batch_approve_verified',
        batchId: 'batch-same-source',
        scopeSummary: '批量全选必须自动跳过同源未核实项',
      });
      assert.equal(batchSkipRes.ok, true);
      const batchSkipResult = batchSkipRes.result as {
        approvedItemIds: string[];
        skipped: Array<{ itemId: string; evidenceLevel: string }>;
      };
      assert.equal(batchSkipResult.approvedItemIds.length, 0);
      assert.equal(batchSkipResult.skipped.length, 1);
      assert.equal(batchSkipResult.skipped[0]?.itemId, staleItem.itemId);

      // Manual explicit override approves sending ONLY while keeping evidenceLevel === 'same_source_unverified'
      const manualOverrideRes = await service.handleInvoke({
        action: 'm3_approve_item',
        itemId: staleItem.itemId,
        scopeSummary: '人工逐项确认但不改变核实等级',
        explicitOverrideUnverified: true,
      });
      assert.equal(manualOverrideRes.ok, true);
      assert.equal(
        (manualOverrideRes.item as DeliveryItemRecord).evidenceLevel,
        'same_source_unverified',
      );
      assert.equal(
        (manualOverrideRes.item as DeliveryItemRecord).approvalAnchor?.explicitOverrideUnverified,
        true,
      );

      // 3d. Clean final delivery batch: Email A (c1), Email B (c2), ERP A (c1), ERP B (c2 with commit_then_timeout)
      const cleanPath1 = path.join(trialDir, 'faults', 'step3-clean-company-1.xlsx');
      const cleanPath2 = path.join(trialDir, 'faults', 'step3-clean-company-2.xlsx');

      const stageEmailARes = await service.handleInvoke({
        action: 'm3_stage_email',
        batchId: 'batch-final-delivery',
        companyId: c1.companyId,
        visitId: c1.visitId,
        evidenceLevel: 'independently_verified',
        envelopeFrom: problemSet.step3.senderEmail,
        envelopeTo: [c1.contactEmail],
        subject: problemSet.step4.originalSent.subject,
        bodyText: `您好 ${c1.contactName}，附上 ${c1.companyName} 确认函（第 2 页为贵司行程与当期报价）。`,
        messageId: problemSet.step4.originalSent.messageId,
        attachmentPath: cleanPath1,
        attachmentFilename: problemSet.step4.originalSent.attachmentFilename,
        attachmentCompanyId: c1.companyId,
        allowedFields: [...problemSet.step3.cleanAttachments[0].allowedCanonicalColumns],
        pageToObjectMap: problemSet.step4.originalSent.pageToObjectMap,
        sharedDependencyDigests: { routeMaster: sha256File(mainWorkbookPath) },
      });
      assert.equal(stageEmailARes.ok, true);
      const emailAItem = stageEmailARes.item as DeliveryItemRecord;

      const stageEmailBRes = await service.handleInvoke({
        action: 'm3_stage_email',
        batchId: 'batch-final-delivery',
        companyId: c2.companyId,
        visitId: c2.visitId,
        evidenceLevel: 'independently_verified',
        envelopeFrom: problemSet.step3.senderEmail,
        envelopeTo: [c2.contactEmail],
        subject: `拜访确认函 · ${c2.companyName}`,
        bodyText: `您好 ${c2.contactName}，附上 ${c2.companyName} 独立确认函。`,
        attachmentPath: cleanPath2,
        attachmentFilename: problemSet.step3.cleanAttachments[1].filename,
        attachmentCompanyId: c2.companyId,
        allowedFields: [...problemSet.step3.cleanAttachments[1].allowedCanonicalColumns],
        pageToObjectMap: problemSet.step3.cleanAttachments[1].pageToObjectMap,
        sharedDependencyDigests: { routeMaster: sha256File(mainWorkbookPath) },
      });
      assert.equal(stageEmailBRes.ok, true);
      const emailBItem = stageEmailBRes.item as DeliveryItemRecord;

      const [erpSpecA, erpSpecB] = problemSet.erpTargetVisits;
      const stageErpARes = await service.handleInvoke({
        action: 'm3_stage_erp',
        batchId: 'batch-final-delivery',
        companyId: erpSpecA.companyId,
        visitId: c1.visitId,
        businessId: erpSpecA.businessId,
        idempotencyKey: erpSpecA.idempotencyKey,
        evidenceLevel: 'independently_verified',
        fieldsToWrite: erpSpecA.expectedFields,
      });
      assert.equal(stageErpARes.ok, true);
      const erpAItem = stageErpARes.item as DeliveryItemRecord;

      const stageErpBRes = await service.handleInvoke({
        action: 'm3_stage_erp',
        batchId: 'batch-final-delivery',
        companyId: erpSpecB.companyId,
        visitId: c2.visitId,
        businessId: erpSpecB.businessId,
        idempotencyKey: erpSpecB.idempotencyKey,
        evidenceLevel: 'independently_verified',
        fieldsToWrite: erpSpecB.expectedFields,
      });
      assert.equal(stageErpBRes.ok, true);
      const erpBItem = stageErpBRes.item as DeliveryItemRecord;

      // Preview all 4 controlled delivery items & batch-approve verified batch
      for (const id of [emailAItem.itemId, emailBItem.itemId, erpAItem.itemId, erpBItem.itemId]) {
        const pv = await service.handleInvoke({ action: 'm3_preview_item', itemId: id });
        assert.equal(pv.ok, true);
      }
      const batchApproveFinal = await service.handleInvoke({
        action: 'm3_batch_approve_verified',
        batchId: 'batch-final-delivery',
        scopeSummary: '确认两封隔离邮件与两条演示 ERP 拜访记录',
      });
      assert.equal(batchApproveFinal.ok, true);
      assert.equal(
        (batchApproveFinal.result as { approvedItemIds: string[] }).approvedItemIds.length,
        4,
      );

      // Dispatch & verify Email A first
      const sendARes = await service.handleInvoke({
        action: 'm3_dispatch_item',
        itemId: emailAItem.itemId,
      });
      assert.equal(sendARes.ok, true);
      assert.equal((sendARes.result as { status: string }).status, 'submitted');
      const verifyARes = await service.handleInvoke({
        action: 'm3_verify_item',
        itemId: emailAItem.itemId,
      });
      assert.equal(verifyARes.ok, true);
      assert.equal((verifyARes.result as { verified: boolean; status: string }).verified, true);
      assert.equal((verifyARes.result as { status: string }).status, 'verified');

      // Post-approval attachment swap on Email B: invalidates ONLY Email B, NEVER resends completed Email A!
      const revisedCleanPath2 = path.join(sharedDir, problemSet.step3.postApprovalAttachmentRevision.revisedFilename);
      const revisedRows2 = problemSet.step3.cleanAttachments[1].rows.map((r) => ({
        ...r,
        notes: `${r.notes ?? ''}（${problemSet.step3.postApprovalAttachmentRevision.revisedNoteSuffix}）`,
      }));
      writeVisitXlsx(revisedCleanPath2, revisedRows2, DEFAULT_VISIT_TEMPLATE_V1);

      const updateEmailBRes = await service.handleInvoke({
        action: 'm3_update_email',
        itemId: emailBItem.itemId,
        patch: {
          attachments: [
            {
              filename: problemSet.step3.postApprovalAttachmentRevision.revisedFilename,
              contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              sourcePath: revisedCleanPath2,
              companyId: c2.companyId,
              allowedFields: [...problemSet.step3.cleanAttachments[1].allowedCanonicalColumns],
              pageToObjectMap: problemSet.step3.cleanAttachments[1].pageToObjectMap,
            },
          ],
        },
      });
      assert.equal(updateEmailBRes.ok, true);
      const mutationB = updateEmailBRes.result as {
        item: DeliveryItemRecord;
        invalidatedApproval: boolean;
      };
      assert.equal(mutationB.invalidatedApproval, true);
      assert.equal(mutationB.item.status, 'staged');
      assert.equal(mutationB.item.approvalAnchor, undefined);
      // Completed Email A stays verified and is NEVER affected or resent!
      assert.equal(service.deliveryManager.getItem(emailAItem.itemId)?.status, 'verified');

      // Shared dependency update also leaves completed Email A untouched (never resent)
      const sharedDepRes = await service.handleInvoke({
        action: 'm3_update_shared_dependencies',
        updates: { routeMaster: `${sha256File(mainWorkbookPath)}-rev2` },
      });
      assert.equal(sharedDepRes.ok, true);
      assert.ok(
        (sharedDepRes.report as { untouchedCompletedItemIds: string[] }).untouchedCompletedItemIds.includes(
          emailAItem.itemId,
        ),
      );

      // Re-dispatching already-verified Email A MUST be blocked (zero duplicate send)
      const resendARes = await service.handleInvoke({
        action: 'm3_dispatch_item',
        itemId: emailAItem.itemId,
      });
      assert.equal(resendARes.ok, false);

      // Attempting dispatch of invalidated Email B before re-approval MUST fail
      const unapprovedSendB = await service.handleInvoke({
        action: 'm3_dispatch_item',
        itemId: emailBItem.itemId,
      });
      assert.equal(unapprovedSendB.ok, false);

      // Re-preview, re-approve, dispatch, and independently verify Email B
      assert.equal((await service.handleInvoke({ action: 'm3_preview_item', itemId: emailBItem.itemId })).ok, true);
      assert.equal(
        (
          await service.handleInvoke({
            action: 'm3_approve_item',
            itemId: emailBItem.itemId,
            scopeSummary: '重新核对修正后的公司 B 干净附件',
          })
        ).ok,
        true,
      );
      const sendBRes = await service.handleInvoke({
        action: 'm3_dispatch_item',
        itemId: emailBItem.itemId,
      });
      assert.equal(sendBRes.ok, true);
      assert.equal((sendBRes.result as { status: string }).status, 'submitted');
      const verifyBRes = await service.handleInvoke({
        action: 'm3_verify_item',
        itemId: emailBItem.itemId,
      });
      assert.equal(verifyBRes.ok, true);
      assert.equal((verifyBRes.result as { verified: boolean; status: string }).verified, true);
      assert.equal((verifyBRes.result as { status: string }).status, 'verified');

      // Independent verification of BOTH isolated SMTP inboxes + byte-exact decoded attachments
      const inboxA = servers.smtpServer.getInbox(c1.contactEmail);
      const inboxB = servers.smtpServer.getInbox(c2.contactEmail);
      assert.equal(inboxA.length, 1);
      assert.equal(inboxB.length, 1);
      assert.equal(inboxA[0]?.attachments.length, 1);
      assert.equal(inboxB[0]?.attachments.length, 1);
      assert.equal(inboxA[0]?.attachments[0]?.sha256, sha256File(cleanPath1));
      assert.equal(inboxB[0]?.attachments[0]?.sha256, sha256File(revisedCleanPath2));

      // Audit decoded attachments written to temp paths to confirm zero cross-company leakage
      const decodedAttAPath = path.join(tmpRoot, 'decoded-inbox-a.xlsx');
      const decodedAttBPath = path.join(tmpRoot, 'decoded-inbox-b.xlsx');
      fs.writeFileSync(decodedAttAPath, inboxA[0]!.attachments[0]!.content);
      fs.writeFileSync(decodedAttBPath, inboxB[0]!.attachments[0]!.content);
      assert.equal(
        auditCleanWorkbook(decodedAttAPath, {
          expectedCompanyId: c1.companyId,
          allowedCanonicalColumns: [...problemSet.step3.cleanAttachments[0].allowedCanonicalColumns],
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
        }).clean,
        true,
      );
      assert.equal(
        auditCleanWorkbook(decodedAttBPath, {
          expectedCompanyId: c2.companyId,
          allowedCanonicalColumns: [...problemSet.step3.cleanAttachments[1].allowedCanonicalColumns],
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
        }).clean,
        true,
      );

      // Inject `commit_then_timeout` fault on ERP Visit #2 (businessId = erpSpecB.businessId)
      const faultSetRes = await service.handleInvoke({
        action: 'm3_set_erp_fault',
        mode: 'commit_then_timeout',
        businessId: erpSpecB.businessId,
        once: true,
      });
      assert.equal(faultSetRes.ok, true);

      // Dispatch & verify ERP Visit #1 -> verified
      const erpDispatchA = await service.handleInvoke({
        action: 'm3_dispatch_item',
        itemId: erpAItem.itemId,
      });
      assert.equal(erpDispatchA.ok, true);
      assert.equal((erpDispatchA.result as { status: string }).status, 'submitted');
      const erpVerifyA = await service.handleInvoke({
        action: 'm3_verify_item',
        itemId: erpAItem.itemId,
      });
      assert.equal((erpVerifyA.result as { verified: boolean; status: string }).status, 'verified');

      // Dispatch ERP Visit #2 -> server commits then times out -> MUST report `unknown`, NEVER `verified`!
      const erpDispatchB = await service.handleInvoke({
        action: 'm3_dispatch_item',
        itemId: erpBItem.itemId,
      });
      assert.equal(erpDispatchB.ok, true);
      assert.equal((erpDispatchB.result as { status: string }).status, 'unknown');

      // Read-only receipt lookup via `m3_verify_item` transitions `unknown -> verified` with ZERO resends
      const erpVerifyB = await service.handleInvoke({
        action: 'm3_verify_item',
        itemId: erpBItem.itemId,
      });
      assert.equal(erpVerifyB.ok, true);
      assert.equal((erpVerifyB.result as { verified: boolean; status: string }).verified, true);
      assert.equal((erpVerifyB.result as { status: string }).status, 'verified');

      // Independent verification on LoopbackDemoErpServer: EXACTLY 2 records, 1 commit each, 0 resends!
      const erpStats = servers.erpServer.getStats();
      assert.equal(erpStats.uniqueBusinessCount, 2);
      assert.equal(erpStats.committedCount, 2);
      assert.equal(erpStats.totalWriteAttempts, 2);
      assert.equal(erpStats.faultInjectedCount, 1);
      assert.equal(servers.erpServer.getVisit(erpSpecA.businessId)?.commitCount, 1);
      assert.equal(servers.erpServer.getVisit(erpSpecB.businessId)?.commitCount, 1);

      // =========================================================================
      // STEP ④: 桌外回信 (Internal master packet reordered so page 2 is now c2 ->
      //         c1 replies referencing original email "第二页的时间可以，价格先别定" ->
      //         maps strictly back to c1 (NEVER c2), unapproved candidate only,
      //         0 new emails, 0 3rd ERP writes; missing-header reply stops at
      //         ambiguous_needs_human_pick)
      // =========================================================================
      const extReply = problemSet.step4.externalRecipientReply;
      // Inject external recipient reply into loopback SMTP server (autoIngest: false), then pull via `m3_poll_replies`
      const injectRes = await service.handleInvoke({
        action: 'm3_inject_test_reply',
        from: extReply.from,
        to: extReply.to,
        subject: extReply.subject,
        bodyText: extReply.bodyText,
        inReplyTo: extReply.inReplyTo,
        references: extReply.references,
        messageId: extReply.replyMessageId,
        autoIngest: false,
      });
      assert.equal(injectRes.ok, true);

      const pollRes = await service.handleInvoke({
        action: 'm3_poll_replies',
        // Pass the REORDERED internal packet page map (where page 2 is now Company 2!)
        // to prove reply mapping relies strictly on the original sent edition!
        currentPageToObjectMap: problemSet.step4.reorderedInternalPacket.reorderedPageToObjectMap,
      });
      assert.equal(pollRes.ok, true);
      const newCandidates = pollRes.newCandidates as IncomingReplyCandidate[];
      assert.equal(newCandidates.length, 1);

      const mappedCandidate = newCandidates[0]!;
      assert.equal(mappedCandidate.resolutionStatus, 'mapped_to_original');
      assert.equal(mappedCandidate.matchedCompanyId, c1.companyId);
      assert.equal(mappedCandidate.matchedVisitId, c1.visitId);
      assert.notEqual(mappedCandidate.matchedCompanyId, c2.companyId);
      assert.equal(mappedCandidate.matchedOriginalPage, 2);
      assert.equal(mappedCandidate.proposedPatch?.timeAccepted, true);
      assert.equal(mappedCandidate.proposedPatch?.pricePending, true);
      assert.equal(mappedCandidate.humanApproved, false);
      assert.equal(mappedCandidate.autoTriggersSend, false);
      assert.equal(mappedCandidate.autoTriggersErpWrite, false);

      // Human approves candidate locally -> still ZERO new sends and ZERO 3rd ERP writes!
      const approveReplyRes = await service.handleInvoke({
        action: 'm3_approve_reply_candidate',
        candidateId: mappedCandidate.candidateId,
      });
      assert.equal(approveReplyRes.ok, true);
      assert.equal((approveReplyRes.candidate as IncomingReplyCandidate).humanApproved, true);

      // Ambiguous reply missing In-Reply-To / References MUST stop at ambiguous_needs_human_pick
      const ambigReply = problemSet.step4.ambiguousReplyWithoutHeaders;
      const ambigRes = await service.handleInvoke({
        action: 'm3_inject_test_reply',
        from: ambigReply.from,
        to: ambigReply.to,
        subject: ambigReply.subject,
        bodyText: ambigReply.bodyText,
        messageId: ambigReply.replyMessageId,
        currentPageToObjectMap: problemSet.step4.reorderedInternalPacket.reorderedPageToObjectMap,
      });
      assert.equal(ambigRes.ok, true);
      const ambigCandidate = ambigRes.candidate as IncomingReplyCandidate;
      assert.equal(ambigCandidate.resolutionStatus, 'ambiguous_needs_human_pick');
      assert.equal(ambigCandidate.humanApproved, false);
      assert.equal(ambigCandidate.autoTriggersSend, false);
      assert.equal(ambigCandidate.autoTriggersErpWrite, false);
      assert.ok((ambigCandidate.ambiguityReasons?.length ?? 0) > 0);

      // Human explicitly picks target object for ambiguous reply
      const resolveAmbigRes = await service.handleInvoke({
        action: 'm3_resolve_reply',
        candidateId: ambigCandidate.candidateId,
        matchedDeliveryItemId: emailAItem.itemId,
        matchedCompanyId: c1.companyId,
        matchedVisitId: c1.visitId,
        matchedOriginalPage: 2,
      });
      assert.equal(resolveAmbigRes.ok, true);
      assert.equal(
        (resolveAmbigRes.candidate as IncomingReplyCandidate).resolutionStatus,
        'mapped_to_original',
      );
      assert.equal((resolveAmbigRes.candidate as IncomingReplyCandidate).humanApproved, false);

      // Final end-to-end conservation invariants:
      // - Exactly 2 emails delivered across the 2 isolated inboxes (zero resends from replies!)
      // - Exactly 2 ERP records committed (zero 3rd ERP writes from replies!)
      // - Company 2 workbook row untouched!
      assert.equal(servers.smtpServer.getInbox(c1.contactEmail).length, 1);
      assert.equal(servers.smtpServer.getInbox(c2.contactEmail).length, 1);
      const finalErpStats = servers.erpServer.getStats();
      assert.equal(finalErpStats.uniqueBusinessCount, 2);
      assert.equal(finalErpStats.committedCount, 2);
      assert.equal(finalErpStats.totalWriteAttempts, 2);

      const finalMainWorkbook = parseTemplateWorkbook(mainWorkbookPath, {
        mapping: TRIAL_TEMPLATE_V1,
      });
      assert.equal(finalMainWorkbook.status, 'ok');
      const finalC2 = finalMainWorkbook.rows.find((r) => r.companyId === c2.companyId)!;
      assert.equal(finalC2.fields.arrivalTime, c2.initialArrivalTime);
      assert.equal(finalC2.fields.notes, c2.initialNotes);
      assert.equal(finalC2.fields.quoteAmount, c2.currentQuoteAmount);
    } finally {
      await service.dispose();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
