import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { HumanConstraintRevision, HumanDecisionRecord } from '@batonpass/protocol';
import {
  DecisionImpactAnalyzer,
  DecisionImpactError,
  analyzeDecisionImpact,
  applyInlineHumanRevision,
  buildRevisionDeltaBrief,
  buildSimulatedMergedWorkspace,
} from '../src/decision-impact.js';

function makeTempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeText(dir: string, rel: string, content: string): void {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function makeDecision(overrides: Partial<HumanDecisionRecord>): HumanDecisionRecord {
  const now = 1_760_000_000_000;
  return {
    decisionId: 'dec_test',
    source: 'human_ask',
    provenance: 'human_verified',
    summary: '保留现场编程',
    branchId: 'br_main',
    scope: 'this_task',
    status: 'confirmed',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test('buildSimulatedMergedWorkspace overlays staged changes read-only, skips unsafe/binary/oversized files, and leaks zero host paths', () => {
  const root = makeTempDir('bp-impact-sim-');
  const outsideFile = path.join(root, 'outside-secret.txt');
  const liveDir = path.join(root, 'live-workspace');
  fs.mkdirSync(liveDir, { recursive: true });
  fs.writeFileSync(outsideFile, 'secret outside content', 'utf8');

  try {
    writeText(liveDir, 'plan.md', '# 沙龙议程\n- 15:00 分桌讨论\n');
    writeText(liveDir, 'theme.json', JSON.stringify({ seating: 'fixed_rows', budgetTier: 'low' }, null, 2));
    writeText(liveDir, 'budget.md', '# 预算\n- 茶歇：常规茶水、瓶装水\n');
    writeText(liveDir, 'obsolete.md', 'old file to delete');
    writeText(liveDir, '.git/HEAD', 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(liveDir, 'poster.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    fs.writeFileSync(path.join(liveDir, 'raw.dat'), Buffer.from([0x61, 0x00, 0x62]));
    fs.writeFileSync(path.join(liveDir, 'bad-utf8.txt'), Buffer.from([0xff, 0xfe, 0xfd]));
    fs.writeFileSync(path.join(liveDir, 'huge.txt'), 'x'.repeat(260 * 1024), 'utf8');
    fs.symlinkSync(outsideFile, path.join(liveDir, 'escape-link.md'));

    const beforePlan = fs.readFileSync(path.join(liveDir, 'plan.md'), 'utf8');

    const sim = buildSimulatedMergedWorkspace({
      liveTargetDir: liveDir,
      stagedFilesByRelPath: new Map([
        ['plan.md', '# 沙龙议程\n- 15:00 前后排结对讨论\n'],
        ['guest-welcome.md', '# 欢迎函\n期待与您围桌交流。\n'],
      ]),
      deletedRelPaths: ['obsolete.md'],
    });

    // Staged files overlaid, untouched live files preserved, deleted file omitted
    assert.equal(sim.files['plan.md'], '# 沙龙议程\n- 15:00 前后排结对讨论\n');
    assert.equal(sim.files['guest-welcome.md'], '# 欢迎函\n期待与您围桌交流。\n');
    assert.ok(sim.files['theme.json']?.includes('"fixed_rows"'));
    assert.ok(sim.files['budget.md']?.includes('常规茶水'));
    assert.equal(sim.files['obsolete.md'], undefined);
    assert.deepEqual(sim.stagedRelPaths, ['guest-welcome.md', 'plan.md']);
    assert.deepEqual(sim.preservedLiveRelPaths, ['budget.md', 'theme.json']);
    assert.deepEqual(sim.deletedRelPaths, ['obsolete.md']);

    // Unsafe / non-text files skipped and honestly reported
    const reasonsByPath = new Map(sim.excludedFiles.map((e) => [e.relativePath, e.reason]));
    assert.equal(reasonsByPath.get('.git'), 'git_internal');
    assert.equal(reasonsByPath.get('escape-link.md'), 'symlink');
    assert.equal(reasonsByPath.get('poster.png'), 'binary_file');
    assert.equal(reasonsByPath.get('raw.dat'), 'binary_file');
    assert.equal(reasonsByPath.get('bad-utf8.txt'), 'invalid_utf8');
    assert.equal(reasonsByPath.get('huge.txt'), 'oversized');

    // Disk strictly untouched (read-only guarantee)
    assert.equal(fs.readFileSync(path.join(liveDir, 'plan.md'), 'utf8'), beforePlan);
    assert.equal(fs.existsSync(path.join(liveDir, 'guest-welcome.md')), false);
    assert.equal(fs.existsSync(path.join(liveDir, 'obsolete.md')), true);

    // Zero hostPath leakage in excluded files or simulated output
    assert.equal(JSON.stringify(sim).includes(liveDir), false);

    // Reject path traversal & symlink root
    assert.throws(
      () =>
        buildSimulatedMergedWorkspace({
          liveTargetDir: liveDir,
          stagedFilesByRelPath: { '../escape.md': 'nope' },
        }),
      (err: unknown) => err instanceof DecisionImpactError && err.code === 'INVALID_RELATIVE_PATH',
    );
    const symlinkDir = path.join(root, 'live-symlink');
    fs.symlinkSync(liveDir, symlinkDir);
    assert.throws(
      () =>
        buildSimulatedMergedWorkspace({
          liveTargetDir: symlinkDir,
          stagedFilesByRelPath: {},
        }),
      (err: unknown) => err instanceof DecisionImpactError && err.code === 'UNSAFE_PATH',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Salon 4 constraint families + invalid JSON syntax are caught deterministically with exact locations', () => {
  const workspace: Record<string, string> = {
    'theme.json': JSON.stringify(
      {
        seating: 'fixed_rows',
        budgetTier: 'low',
        budgetCap: 1500,
        startTime: '14:00',
        room: '302 报告厅',
      },
      null,
      2,
    ),
    'plan.md': [
      '# 技术沙龙议程',
      '开场时间：14:00，地点：302 报告厅',
      '签到时间：13:30',
      '',
      '## 核心环节',
      '- 14:15 Live Coding 现场编程演示',
      '- 15:15 分桌讨论（每组 6 人）',
    ].join('\n'),
    'guest-welcome.md': [
      '# 嘉宾欢迎函',
      '活动开始时间：15:00，地点：201 会议室。',
      '',
      '## 现场体验',
      '- 期待与您围桌交流，共同探讨工程实践。',
      '- 现场提供现磨手冲咖啡与精致茶点。',
    ].join('\n'),
    'equipment.json': JSON.stringify(
      {
        projector: false,
        power: true,
        wifi: true,
      },
      null,
      2,
    ),
    'catering.json': JSON.stringify(
      {
        coffee: 'pour-over coffee',
        estimatedCost: 3200,
      },
      null,
      2,
    ),
    'broken.json': '{\n  "title": "bad json",\n  "missingClose": true\n',
  };

  const impact = analyzeDecisionImpact({
    mergeId: 'mrg_salon_4fam',
    planRevision: 2,
    workspace,
    mergeInstruction: '保留现场编程，场地采用固定排椅，预算不涨',
    now: () => 1_760_000_000_000,
  });

  assert.equal(impact.semanticAuditApplied, false);
  assert.ok(impact.summary.contradiction >= 7, `expected >= 7 contradictions, got ${impact.summary.contradiction}`);

  // 1. Seating contradictions in plan.md ("分桌讨论") and guest-welcome.md ("围桌交流")
  const planSeating = impact.items.find(
    (i) => i.relativePath === 'plan.md' && i.status === 'contradiction' && i.excerpt?.includes('分桌讨论'),
  );
  assert.ok(planSeating, 'plan.md 分桌讨论 should be flagged as contradiction');
  assert.equal(planSeating.lineNumber, 7);
  assert.equal(planSeating.locationHint, '## 核心环节');
  assert.equal(planSeating.evidenceBasis, 'deterministic_rule');

  const welcomeSeating = impact.items.find(
    (i) => i.relativePath === 'guest-welcome.md' && i.status === 'contradiction' && i.excerpt?.includes('围桌交流'),
  );
  assert.ok(welcomeSeating, 'guest-welcome.md 围桌交流 should be flagged as contradiction');
  assert.equal(welcomeSeating.lineNumber, 5);
  assert.equal(welcomeSeating.locationHint, '## 现场体验');
  assert.equal(welcomeSeating.evidenceBasis, 'deterministic_rule');

  // 2. Budget & refreshments contradictions (welcome letter + catering.json coffee + numeric budgetCap)
  assert.ok(
    impact.items.some(
      (i) =>
        i.relativePath === 'guest-welcome.md' &&
        i.status === 'contradiction' &&
        i.excerpt?.includes('手冲咖啡'),
    ),
  );
  assert.ok(
    impact.items.some(
      (i) => i.relativePath === 'catering.json' && i.locationHint === 'coffee' && i.status === 'contradiction',
    ),
  );
  assert.ok(
    impact.items.some(
      (i) => i.relativePath === 'catering.json' && i.locationHint === 'estimatedCost' && i.status === 'contradiction',
    ),
  );

  // 3. Equipment & Live Coding contradiction (`projector: false`)
  const equipConflict = impact.items.find(
    (i) => i.relativePath === 'equipment.json' && i.locationHint === 'projector' && i.status === 'contradiction',
  );
  assert.ok(equipConflict, 'equipment.json projector:false must conflict with Live Coding');
  assert.equal(equipConflict.evidenceBasis, 'deterministic_rule');

  // 4. Agenda <-> Welcome Letter mismatches (startTime 14:00 vs 15:00 & room 302 报告厅 vs 201 会议室)
  assert.ok(
    impact.items.some(
      (i) =>
        i.relativePath === 'guest-welcome.md' &&
        i.sourceKind === 'cross_file_audit' &&
        i.status === 'contradiction' &&
        i.explanation.includes('开场时间'),
    ),
  );
  assert.ok(
    impact.items.some(
      (i) =>
        i.relativePath === 'guest-welcome.md' &&
        i.sourceKind === 'cross_file_audit' &&
        i.status === 'contradiction' &&
        i.explanation.includes('场地房间'),
    ),
  );

  // 5. Broken JSON syntax caught deterministically
  const brokenJson = impact.items.find(
    (i) => i.relativePath === 'broken.json' && i.status === 'contradiction',
  );
  assert.ok(brokenJson);
  assert.equal(brokenJson.evidenceBasis, 'deterministic_rule');
  assert.match(brokenJson.explanation, /JSON 语法无效/);
});

test('Clean no-conflict control case reports zero contradictions, zero unknowns, and aligned quotes', () => {
  const workspace: Record<string, string> = {
    'theme.json': JSON.stringify(
      {
        seating: 'fixed_rows',
        budgetTier: 'low',
        budgetCap: 1500,
        startTime: '14:00',
        room: '302 报告厅',
      },
      null,
      2,
    ),
    'plan.md': [
      '# 技术沙龙议程',
      '签到时间：13:30',
      '开场时间：14:00，地点：302 报告厅',
      '',
      '## 议程明细',
      '- 场地采用固定排椅（不再使用圆桌互动）。',
      '- 14:15 Live Coding 现场编程演示',
      '- 15:15 前后排结对讨论与举手问答',
    ].join('\n'),
    'guest-welcome.md': [
      '# 嘉宾欢迎函',
      '签到时间：13:30，正式开场时间：14:00，地点：302 报告厅。',
      '- 现场提供常规茶水与瓶装水。',
      '- 欢迎参与 Live Coding 现场编程与前后排结对讨论。',
    ].join('\n'),
    'equipment.md': [
      '# 设备清单',
      '- 投影仪与 HDMI / USB-C 转接头已就位',
      '- 讲台电源插线板齐备',
      '- 现场稳定 Wi-Fi 与备份热点已测试',
    ].join('\n'),
    'budget.md': [
      '# 预算表',
      '- 茶歇：常规茶水、瓶装水与基础小点心（总预算 ¥1,500，预算不涨）',
    ].join('\n'),
  };

  const impact = analyzeDecisionImpact({
    mergeId: 'mrg_clean_control',
    planRevision: 1,
    workspace,
    mergeInstruction: '保留现场编程，场地固定排椅，预算不涨',
    now: () => 1_760_000_000_000,
  });

  assert.equal(impact.summary.contradiction, 0, JSON.stringify(impact.items, null, 2));
  assert.equal(impact.summary.needsReview, 0, JSON.stringify(impact.items, null, 2));
  assert.equal(impact.summary.unknown, 0, JSON.stringify(impact.items, null, 2));
  assert.ok(impact.summary.aligned >= 5);
  assert.equal(impact.semanticAuditApplied, false);
  assert.match(impact.coverageNote, /未执行语义模型审计/);
});

test('Insufficient-material case emits honest unknown status and discloses excluded files in coverageNote', () => {
  const root = makeTempDir('bp-impact-unknown-');
  try {
    writeText(root, 'plan.md', '# 沙龙议程\n- 14:15 Live Coding 现场编程\n');
    fs.writeFileSync(path.join(root, 'floorplan.pdf'), Buffer.from('%PDF-1.7\x00binary'));

    const sim = buildSimulatedMergedWorkspace({
      liveTargetDir: root,
      stagedFilesByRelPath: {},
    });

    const impact = analyzeDecisionImpact({
      mergeId: 'mrg_insufficient',
      planRevision: 1,
      workspace: sim,
      mergeInstruction: '保留 A 的现场编程，预算不涨',
      now: () => 1_760_000_000_000,
    });

    assert.equal(impact.summary.contradiction, 0);
    assert.ok(impact.summary.unknown >= 2, 'missing equipment checklist and budget material must yield unknown');
    const equipUnknown = impact.items.find(
      (i) => i.status === 'unknown' && i.locationHint === 'equipment / AV checklist',
    );
    const budgetUnknown = impact.items.find(
      (i) => i.status === 'unknown' && i.locationHint === 'budget / refreshments',
    );
    assert.ok(equipUnknown);
    assert.ok(budgetUnknown);
    assert.equal(equipUnknown.evidenceBasis, 'deterministic_rule');
    assert.match(impact.coverageNote, /floorplan\.pdf \(binary_file\)/);
    assert.match(impact.coverageNote, /unknown/);
    assert.equal(impact.coverageNote.includes(root), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex §4 mid-flight human constraint revision + inline resolution + RevisionDeltaBrief preserves unaffected tea-break items', () => {
  const analyzer = new DecisionImpactAnalyzer({ now: () => 1_760_000_100_000 });

  const initialFiles: Record<string, string> = {
    'plan.md': [
      '# 沙龙议程',
      '- 14:15 Live Coding 现场编程',
      '- 15:15 分桌讨论（每组 6 人）',
    ].join('\n'),
    'guest-welcome.md': [
      '# 嘉宾欢迎函',
      '- 期待与您围桌交流，一起讨论实战经验。',
    ].join('\n'),
    'budget.md': [
      '# 预算明细',
      '- 茶歇：常规茶水、瓶装水与基础点心（总预算 ¥1,500）',
    ].join('\n'),
    'equipment.md': [
      '# 设备清单',
      '- 投影仪 + HDMI 转接头、讲台电源插座、场馆 Wi-Fi 齐备',
    ].join('\n'),
  };

  // Step 1: Human adds mid-flight revision overriding initial roundtable intent -> "场地改为固定排椅"
  let revisions: HumanConstraintRevision[] = [];
  revisions = analyzer.applyInlineRevision(revisions, {
    revisionId: 'rev_fixed_seating',
    mergeId: 'mrg_salon_midflight',
    constraintText: '场地改为固定排椅',
    createdAt: 1_760_000_100_000,
  });

  const impactAfterGlobalRev = analyzer.analyze({
    mergeId: 'mrg_salon_midflight',
    planRevision: 2,
    workspace: initialFiles,
    mergeInstruction: '保留 A 的现场编程和 B 的圆桌互动，预算不涨',
    revisions,
  });

  // Both plan.md ("分桌讨论") and guest-welcome.md ("围桌交流") immediately flagged!
  const planConflict = impactAfterGlobalRev.items.find(
    (i) => i.relativePath === 'plan.md' && i.status === 'contradiction',
  );
  const welcomeConflict = impactAfterGlobalRev.items.find(
    (i) => i.relativePath === 'guest-welcome.md' && i.status === 'contradiction',
  );
  const preservedBudget = impactAfterGlobalRev.items.find(
    (i) => i.relativePath === 'budget.md' && i.status === 'preserved_unaffected',
  );
  assert.ok(planConflict, 'plan.md 分桌讨论 must be flagged');
  assert.ok(welcomeConflict, 'guest-welcome.md 围桌交流 must be flagged');
  assert.ok(preservedBudget, 'budget.md tea-break item must be marked preserved_unaffected');
  assert.equal(impactAfterGlobalRev.summary.preservedUnaffected, 1);

  // Step 2: Human clicks plan.md item and edits inline to "前后排结对讨论"
  revisions = analyzer.applyInlineRevision(revisions, {
    revisionId: 'rev_inline_plan',
    mergeId: 'mrg_salon_midflight',
    constraintText: '将议程里的分桌讨论改为前后排结对讨论',
    targetImpactId: planConflict.impactId,
    targetRelativePath: 'plan.md',
    targetReplacementText: '前后排结对讨论',
    createdAt: 1_760_000_105_000,
  });

  // 2a. Before plan.md text is updated: honestly marked needs_review (pending apply), NOT falsely aligned
  const impactPendingWrite = analyzer.analyze({
    mergeId: 'mrg_salon_midflight',
    planRevision: 3,
    workspace: initialFiles,
    mergeInstruction: '保留 A 的现场编程和 B 的圆桌互动，预算不涨',
    revisions,
  });
  const pendingPlanItem = impactPendingWrite.items.find((i) => i.impactId === planConflict.impactId);
  assert.ok(pendingPlanItem);
  assert.equal(pendingPlanItem.humanResolutionText, '前后排结对讨论');
  assert.equal(pendingPlanItem.status, 'needs_review');

  // 2b. After plan.md text is updated with "前后排结对讨论": plan.md becomes aligned, guest-welcome.md stays contradiction!
  const updatedFiles: Record<string, string> = {
    ...initialFiles,
    'plan.md': initialFiles['plan.md']!.replace('分桌讨论（每组 6 人）', '前后排结对讨论'),
  };
  const impactAfterInlineEdit = analyzer.analyze({
    mergeId: 'mrg_salon_midflight',
    planRevision: 4,
    workspace: updatedFiles,
    mergeInstruction: '保留 A 的现场编程和 B 的圆桌互动，预算不涨',
    revisions,
  });

  const resolvedPlanItem = impactAfterInlineEdit.items.find(
    (i) => i.relativePath === 'plan.md' && i.humanResolutionText === '前后排结对讨论',
  );
  assert.ok(resolvedPlanItem, 'updated plan.md item must carry humanResolutionText');
  assert.equal(resolvedPlanItem.status, 'aligned');

  const remainingWelcomeConflict = impactAfterInlineEdit.items.find(
    (i) => i.relativePath === 'guest-welcome.md' && i.status === 'contradiction',
  );
  assert.ok(remainingWelcomeConflict, 'guest-welcome.md 围桌交流 must remain flagged until aligned');

  const stillPreservedBudget = impactAfterInlineEdit.items.find(
    (i) => i.relativePath === 'budget.md' && i.status === 'preserved_unaffected',
  );
  assert.ok(stillPreservedBudget, 'budget.md tea-break must stay preserved_unaffected');

  // Step 3: Build incremental RevisionDeltaBrief for Channel A / DSH
  const brief = analyzer.buildRevisionDeltaBrief(revisions, impactAfterInlineEdit);
  assert.equal(brief.updatedConstraints.length, 2);
  assert.equal(brief.humanResolvedItems.length, 1);
  assert.equal(brief.humanResolvedItems[0]?.relativePath, 'plan.md');
  assert.equal(brief.remainingImpactedItems.length, 1);
  assert.equal(brief.remainingImpactedItems[0]?.relativePath, 'guest-welcome.md');
  assert.equal(brief.preservedItems.length, 1);
  assert.equal(brief.preservedItems[0]?.relativePath, 'budget.md');
  assert.match(brief.markdown, /场地改为固定排椅/);
  assert.match(brief.markdown, /前后排结对讨论/);
  assert.match(brief.markdown, /guest-welcome\.md/);
  assert.match(brief.markdown, /围桌交流/);
  assert.match(brief.markdown, /budget\.md/);
});

test('Codex P0-2 filtering ignores retracted, expired, superseded, conflicted, and non-human_verified decisions', () => {
  const now = 1_760_000_500_000;
  const decisions: HumanDecisionRecord[] = [
    makeDecision({ decisionId: 'dec_retracted', summary: '场地改为固定排椅', status: 'retracted' }),
    makeDecision({ decisionId: 'dec_conflict', summary: '预算不涨', status: 'conflict' }),
    makeDecision({ decisionId: 'dec_expired', summary: '场地改为固定排椅', expiresAt: now - 1 }),
    makeDecision({ decisionId: 'dec_superseded', summary: '场地改为固定排椅', supersededBy: 'dec_new' }),
    makeDecision({ decisionId: 'dec_observed', summary: '场地改为固定排椅', provenance: 'system_observed', status: 'observed' }),
    makeDecision({ decisionId: 'dec_agent', summary: '场地改为固定排椅', provenance: 'agent_reported', status: 'confirmed' }),
    makeDecision({
      decisionId: 'dec_valid',
      summary: '所有对外文档使用“技术开放日”称呼',
      value: '技术开放日',
      targetObject: 'guest-welcome.md',
      status: 'confirmed',
    }),
  ];

  const impact = analyzeDecisionImpact({
    mergeId: 'mrg_p0_2_filter',
    planRevision: 1,
    workspace: {
      'plan.md': '# 议程\n- 15:00 分桌讨论\n',
      'guest-welcome.md': '# 欢迎函\n- 欢迎参加本次沙龙活动。\n',
    },
    activeDecisions: decisions,
    now: () => now,
  });

  // Only `dec_valid` survives filtering; retracted/expired/agent fixed-seating decisions do NOT flag 分桌讨论!
  assert.deepEqual(
    impact.activeConstraints.map((c) => c.id),
    ['dec_valid'],
  );
  assert.equal(impact.summary.contradiction, 0);
  const missingCustom = impact.items.find((i) => i.sourceId === 'dec_valid');
  assert.ok(missingCustom);
  assert.equal(missingCustom.status, 'needs_review');
  assert.equal(missingCustom.relativePath, 'guest-welcome.md');
});

test('modelAuditHints are strictly forced to model_suggestion, cannot override deterministic rules, and sanitize host paths/secrets', () => {
  const syntheticHostRoot = ['', 'Users', 'example', 'private'].join('/');
  const syntheticHostFile = `${syntheticHostRoot}/plan.md`;
  const syntheticHostNotes = `${syntheticHostRoot}/notes.md`;
  const impact = analyzeDecisionImpact({
    mergeId: 'mrg_model_hints',
    planRevision: 5,
    workspace: {
      'plan.md': `# 议程\n- 路径泄露测试：${syntheticHostFile} 与 sk-secretkey123456789\n- 15:00 分桌讨论\n`,
    },
    mergeInstruction: '场地改为固定排椅',
    modelAuditHints: [
      {
        sourceSummary: `LLM tone check from ${syntheticHostRoot}`,
        relativePath: syntheticHostFile,
        lineNumber: 2,
        excerpt: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload123456.sig123456',
        status: 'needs_review',
        // Deliberately try to spoof deterministic_rule — engine MUST coerce to model_suggestion!
        evidenceBasis: 'deterministic_rule',
        explanation: '语气偏正式，建议润色。',
      },
      {
        sourceSummary: 'LLM self-pass attempt',
        relativePath: 'plan.md',
        status: 'aligned',
        evidenceBasis: 'exact_quote',
        explanation: '模型认为总体没问题。',
      },
    ],
    now: () => 1_760_000_000_000,
  });

  assert.equal(impact.semanticAuditApplied, true);
  // Deterministic contradiction for 分桌讨论 MUST remain intact!
  const detContradiction = impact.items.find(
    (i) => i.relativePath === 'plan.md' && i.status === 'contradiction' && i.evidenceBasis === 'deterministic_rule',
  );
  assert.ok(detContradiction, 'deterministic contradiction must survive model hints');

  const modelItems = impact.items.filter((i) => i.evidenceBasis === 'model_suggestion');
  assert.equal(modelItems.length, 2, 'every modelAuditHint must be coerced to evidenceBasis: model_suggestion');
  // Absolute path in model hint coerced to '(workspace)'
  assert.equal(modelItems[0]?.relativePath, '(workspace)');

  const serialized = JSON.stringify(impact);
  assert.equal(serialized.includes(syntheticHostRoot), false);
  assert.equal(serialized.includes('sk-secretkey123456789'), false);
  assert.equal(serialized.includes('eyJhbGciOiJIUzI1NiJ9'), false);

  const brief = buildRevisionDeltaBrief(
    applyInlineHumanRevision([], {
      mergeId: 'mrg_model_hints',
      constraintText: `参考 ${syntheticHostNotes} 改为固定排椅`,
      createdAt: 1_760_000_000_000,
    }),
    impact,
  );
  assert.equal(brief.markdown.includes(syntheticHostRoot), false);
  assert.equal(brief.markdown.includes('sk-secretkey123456789'), false);
});

test('cross-file contradictions without mergeInstruction, partial equipment unknown, and applyInlineHumanRevision validation', () => {
  const impact = analyzeDecisionImpact({
    mergeId: 'mrg_cross_only',
    planRevision: 1,
    workspace: {
      'theme.json': JSON.stringify({ budgetTier: 'low' }, null, 2),
      'plan.md': '# 沙龙\n- 场地采用固定排椅\n- 14:30 Live Coding 现场编程\n',
      'guest-welcome.md': '# 欢迎\n- 欢迎围桌交流\n- 现场供应精品咖啡与气泡饮\n',
      'equipment.md': '# 设备\n- 会议室配有一台投影仪\n',
    },
    now: () => 1_760_000_000_000,
  });

  // Cross-file Markdown fixed seating vs roundtable detected without mergeInstruction
  assert.ok(
    impact.items.some(
      (i) => i.relativePath === 'guest-welcome.md' && i.status === 'contradiction' && i.excerpt?.includes('围桌交流'),
    ),
  );
  // Cross-file JSON budgetTier:low vs welcome letter luxury refreshments detected without mergeInstruction
  assert.ok(
    impact.items.some(
      (i) => i.relativePath === 'guest-welcome.md' && i.status === 'contradiction' && i.excerpt?.includes('精品咖啡'),
    ),
  );
  // Partial equipment (only projector, missing power & Wi-Fi) honestly emits `unknown`
  const partialUnknown = impact.items.find(
    (i) => i.status === 'unknown' && i.explanation.includes('电源') && i.explanation.includes('Wi-Fi'),
  );
  assert.ok(partialUnknown, 'partial equipment checklist must honestly report missing power/network as unknown');

  // applyInlineHumanRevision replaces earlier edit targeting the same targetImpactId and validates paths
  let revs = applyInlineHumanRevision([], {
    revisionId: 'rev_a',
    mergeId: 'mrg_cross_only',
    constraintText: '先改成举手问答',
    targetImpactId: 'imp_same',
    targetRelativePath: 'plan.md',
    targetReplacementText: '举手问答',
    createdAt: 100,
  });
  revs = applyInlineHumanRevision(revs, {
    revisionId: 'rev_b',
    mergeId: 'mrg_cross_only',
    constraintText: '改为前后排结对讨论',
    targetImpactId: 'imp_same',
    targetRelativePath: 'plan.md',
    targetReplacementText: '前后排结对讨论',
    createdAt: 200,
  });
  assert.equal(revs.length, 1);
  assert.equal(revs[0]?.revisionId, 'rev_b');
  assert.equal(revs[0]?.targetReplacementText, '前后排结对讨论');

  assert.throws(
    () =>
      applyInlineHumanRevision(revs, {
        mergeId: 'mrg_cross_only',
        constraintText: 'bad path',
        targetRelativePath: '../escape.md',
      }),
    (err: unknown) => err instanceof DecisionImpactError && err.code === 'INVALID_RELATIVE_PATH',
  );
  assert.throws(
    () =>
      applyInlineHumanRevision(revs, {
        mergeId: 'mrg_cross_only',
        constraintText: '   ',
      }),
    (err: unknown) => err instanceof DecisionImpactError && err.code === 'INVALID_REVISION',
  );
});
