import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_VISIT_CANONICAL_COLUMNS,
  DEFAULT_VISIT_TEMPLATE_V1,
  DEFAULT_VISIT_TEMPLATE_V2,
  buildZipBuffer,
  parseTemplateWorkbook,
  readZipBuffer,
  writeTemplateWorkbook,
} from '../src/spreadsheet-template.js';
import {
  MARKDOWN_PREAMBLE_KEY,
  applyJsonKeyMultiMerge,
  applyMarkdownSectionMultiMerge,
  applyXlsxMultiNodeCellMerge,
  extractXlsxMultiNodeCellDiffs,
  makeXlsxCellKey,
  parseMarkdownSections,
  planJsonKeyMultiMerge,
  planMarkdownSectionMultiMerge,
} from '../src/structured-diff-helpers.js';

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-struct-diff-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

describe('Stage 7 Layer 2: Structured Multi-Node Diff & Merge Helpers', () => {
  describe('1. extractXlsxMultiNodeCellDiffs & applyXlsxMultiNodeCellMerge', () => {
    it('extracts 3-node cell diffs by (visitId, companyId, field) across V1/V2 templates & swapped rows, holds true conflicts, and applies checkbox/preference merges cleanly', async () => {
      await withTempDir((dir) => {
        const basePath = path.join(dir, 'base.xlsx');
        const nodeAPath = path.join(dir, 'node-a.xlsx');
        const nodeBPath = path.join(dir, 'node-b.xlsx');
        const nodeCPath = path.join(dir, 'node-c.xlsx');
        const mergedPath = path.join(dir, 'merged.xlsx');

        const baseRows = [
          {
            visitId: 'V17',
            companyId: 'COMP-A',
            companyName: '星辰智造',
            arrivalTime: '09:00',
            walkingSegment: '正门 8 分钟',
            address: '创新大道 88 号 A 座',
            notes: '前台登记',
            quoteAmount: '120000',
            quoteQuarter: '2026-Q4',
          },
          {
            visitId: 'V18',
            companyId: 'COMP-B',
            companyName: '远航精密',
            arrivalTime: '11:00',
            walkingSegment: '东门 5 分钟',
            address: '创新大道 88 号 B 座',
            notes: '二楼会议室',
            quoteAmount: '95000',
            quoteQuarter: '2026-Q4',
          },
        ];

        // Node A: changes V17 arrivalTime -> 09:30 and V17 notes -> 带访客证
        const nodeARows = [
          { ...baseRows[0]!, arrivalTime: '09:30', notes: '带访客证' },
          { ...baseRows[1]! },
        ];

        // Node B (written in Template V2 Chinese headers + swapped row order!):
        // changes V17 walkingSegment -> 楼后 3 分钟 AND conflicts with A on V17 notes -> 走后门登记
        const nodeBRowsSwapped = [
          { ...baseRows[1]! },
          { ...baseRows[0]!, walkingSegment: '楼后 3 分钟', notes: '走后门登记' },
        ];

        // Node C: changes V18 arrivalTime -> 11:30, leaves V17 untouched
        const nodeCRows = [
          { ...baseRows[0]! },
          { ...baseRows[1]!, arrivalTime: '11:30' },
        ];

        writeTemplateWorkbook(basePath, {
          sheetName: '拜访表',
          headers: [...DEFAULT_VISIT_CANONICAL_COLUMNS],
          rows: baseRows,
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
        });
        writeTemplateWorkbook(nodeAPath, {
          sheetName: '拜访表',
          headers: [...DEFAULT_VISIT_CANONICAL_COLUMNS],
          rows: nodeARows,
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
        });
        writeTemplateWorkbook(nodeBPath, {
          sheetName: '拜访表',
          headers: [...DEFAULT_VISIT_CANONICAL_COLUMNS].reverse(),
          rows: nodeBRowsSwapped,
          mapping: DEFAULT_VISIT_TEMPLATE_V2,
        });
        writeTemplateWorkbook(nodeCPath, {
          sheetName: '拜访表',
          headers: [...DEFAULT_VISIT_CANONICAL_COLUMNS],
          rows: nodeCRows,
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
        });

        // Extract diffs WITHOUT passing explicit per-node mapping (smart V2 auto-detection works!)
        const diff = extractXlsxMultiNodeCellDiffs({
          baseFilePath: basePath,
          nodeFiles: [
            { nodeId: 'node_a', alias: 'A', filePath: nodeAPath },
            { nodeId: 'node_b', alias: 'B', filePath: nodeBPath },
            { nodeId: 'node_c', alias: 'C', filePath: nodeCPath },
          ],
        });

        assert.equal(diff.status, 'ok');
        assert.equal(diff.changedCells.length, 4);
        assert.equal(diff.conflictCount, 1);
        assert.equal(diff.structuredItems.length, 4);
        assert.equal(diff.fieldMergePlans.length, 4);

        const arrivalDiff = diff.changedCells.find(
          (c) => c.cellKey === makeXlsxCellKey('V17', 'COMP-A', 'arrivalTime'),
        );
        const walkDiff = diff.changedCells.find(
          (c) => c.cellKey === makeXlsxCellKey('V17', 'COMP-A', 'walkingSegment'),
        );
        const notesDiff = diff.changedCells.find(
          (c) => c.cellKey === makeXlsxCellKey('V17', 'COMP-A', 'notes'),
        );
        const compBArrivalDiff = diff.changedCells.find(
          (c) => c.cellKey === makeXlsxCellKey('V18', 'COMP-B', 'arrivalTime'),
        );

        assert.ok(arrivalDiff && walkDiff && notesDiff && compBArrivalDiff);
        assert.equal(arrivalDiff.outcome, 'clean_apply');
        assert.equal(arrivalDiff.chosenNodeId, 'node_a');
        assert.equal(arrivalDiff.chosenValue, '09:30');
        assert.equal(arrivalDiff.aliasValues.A, '09:30');
        assert.equal(arrivalDiff.aliasValues.B, '09:00');
        assert.equal(arrivalDiff.companyName, '星辰智造');

        assert.equal(walkDiff.outcome, 'clean_apply');
        assert.equal(walkDiff.chosenNodeId, 'node_b');
        assert.equal(walkDiff.chosenValue, '楼后 3 分钟');

        assert.equal(notesDiff.outcome, 'hold_conflict');
        assert.equal(notesDiff.chosenValue, undefined);
        assert.deepEqual(notesDiff.changedByAliases, ['A', 'B']);

        assert.equal(compBArrivalDiff.outcome, 'clean_apply');
        assert.equal(compBArrivalDiff.chosenNodeId, 'node_c');
        assert.equal(compBArrivalDiff.chosenValue, '11:30');

        // Applying without resolving conflict MUST fail-closed with conflict_hold
        const blocked = applyXlsxMultiNodeCellMerge({ diff });
        assert.equal(blocked.status, 'conflict_hold');
        assert.deepEqual(blocked.unresolvedCellKeys, [makeXlsxCellKey('V17', 'COMP-A', 'notes')]);

        // Applying with natural-language preference OR explicit resolution + selective checkboxes
        const diffWithPref = extractXlsxMultiNodeCellDiffs({
          baseFilePath: basePath,
          nodeFiles: [
            { nodeId: 'node_a', alias: 'A', filePath: nodeAPath },
            { nodeId: 'node_b', alias: 'B', filePath: nodeBPath },
            { nodeId: 'node_c', alias: 'C', filePath: nodeCPath },
          ],
          preferredNodeByField: {
            notes: 'A',
          },
        });
        assert.equal(diffWithPref.status, 'ok');
        assert.equal(diffWithPref.conflictCount, 0);

        // User unchecks COMP-B arrivalTime so COMP-B remains untouched!
        const applied = applyXlsxMultiNodeCellMerge({
          diff: diffWithPref,
          selectedCellKeys: [
            makeXlsxCellKey('V17', 'COMP-A', 'arrivalTime'),
            makeXlsxCellKey('V17', 'COMP-A', 'walkingSegment'),
            makeXlsxCellKey('V17', 'COMP-A', 'notes'),
          ],
          outputFilePath: mergedPath,
        });
        assert.equal(applied.status, 'ok');
        assert.equal(applied.appliedCellKeys.length, 3);

        const verifyRead = parseTemplateWorkbook(mergedPath, {
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
        });
        assert.equal(verifyRead.status, 'ok');
        const rowA = verifyRead.rows.find((r) => r.visitId === 'V17' && r.companyId === 'COMP-A');
        const rowB = verifyRead.rows.find((r) => r.visitId === 'V18' && r.companyId === 'COMP-B');
        assert.ok(rowA && rowB);
        assert.equal(rowA.fields.arrivalTime, '09:30');
        assert.equal(rowA.fields.walkingSegment, '楼后 3 分钟');
        assert.equal(rowA.fields.notes, '带访客证');
        assert.equal(rowA.fields.quoteAmount, '120000'); // preserved!
        assert.equal(rowB.fields.arrivalTime, '11:00'); // unchecked -> preserved!
        assert.equal(rowB.fields.walkingSegment, '东门 5 分钟');
      });
    });

    it('halts in needs_identification when any node workbook contains formulas or hazards', async () => {
      await withTempDir((dir) => {
        const basePath = path.join(dir, 'base.xlsx');
        const badPath = path.join(dir, 'bad-formula.xlsx');
        writeTemplateWorkbook(basePath, {
          headers: ['visitId', 'companyId', 'quoteAmount'],
          rows: [{ visitId: 'V17', companyId: 'COMP-A', quoteAmount: '100' }],
        });
        writeTemplateWorkbook(badPath, {
          headers: ['visitId', 'companyId', 'quoteAmount'],
          rows: [{ visitId: 'V17', companyId: 'COMP-A', quoteAmount: '200' }],
        });
        // Inject <f> formula into badPath
        const entries = readZipBuffer(fs.readFileSync(badPath));
        const ws = entries.get('xl/worksheets/sheet1.xml')!.toString('utf8');
        entries.set(
          'xl/worksheets/sheet1.xml',
          Buffer.from(
            ws.replace('<c r="C2" s="0" t="s"><v>', '<c r="C2" s="0"><f>100+100</f><v>'),
            'utf8',
          ),
        );
        fs.writeFileSync(
          badPath,
          buildZipBuffer(Array.from(entries.entries()).map(([name, data]) => ({ name, data }))),
        );

        const diff = extractXlsxMultiNodeCellDiffs({
          baseFilePath: basePath,
          nodeFiles: [
            { nodeId: 'node_a', alias: 'A', filePath: basePath },
            { nodeId: 'node_b', alias: 'B', filePath: badPath },
          ],
        });
        assert.equal(diff.status, 'needs_identification');
        assert.equal(diff.preserveBoth, true);
        assert.ok(diff.reasons.includes('formula_detected'));
        assert.equal(diff.failedSources.length, 1);
        assert.equal(diff.failedSources[0]?.source, 'node_b');
      });
    });
  });

  describe('2. planJsonKeyMultiMerge & applyJsonKeyMultiMerge', () => {
    it('merges disjoint nested dot-path keys across 3 nodes, handles deletions & array atomicity, holds conflicts, and honors preferredNodeByKey', () => {
      const baseText = JSON.stringify(
        {
          title: '拜访配置',
          theme: {
            primary: '#111111',
            font: 'Inter',
            compact: false,
          },
          tags: ['v1', 'draft'],
          obsoleteFlag: true,
        },
        null,
        2,
      );

      // Node A: changes theme.primary, updates tags, keeps obsoleteFlag
      const nodeAText = JSON.stringify(
        {
          title: '拜访配置 · 方案 A',
          theme: {
            primary: '#0055ff',
            font: 'Inter',
            compact: false,
          },
          tags: ['v1', 'confirmed'],
          obsoleteFlag: true,
        },
        null,
        2,
      );

      // Node B: changes theme.font, deletes obsoleteFlag, CONFLICTS with A on title
      const nodeBText = JSON.stringify(
        {
          title: '拜访配置 · 方案 B',
          theme: {
            primary: '#111111',
            font: 'PingFang SC',
            compact: false,
          },
          tags: ['v1', 'draft'],
        },
        null,
        2,
      );

      // Node C: adds nested feature flag, changes theme.compact -> true
      const nodeCText = JSON.stringify(
        {
          title: '拜访配置',
          theme: {
            primary: '#111111',
            font: 'Inter',
            compact: true,
          },
          tags: ['v1', 'draft'],
          obsoleteFlag: true,
          delivery: {
            dryRun: false,
          },
        },
        null,
        2,
      );

      const plan = planJsonKeyMultiMerge({
        baseText,
        nodeTexts: [
          { nodeId: 'node_a', alias: 'A', text: nodeAText },
          { nodeId: 'node_b', alias: 'B', text: nodeBText },
          { nodeId: 'node_c', alias: 'C', text: nodeCText },
        ],
      });

      assert.equal(plan.status, 'ok');
      assert.equal(plan.conflictCount, 1);
      assert.deepEqual(plan.conflictKeys, ['title']);

      // Without resolving title conflict, apply MUST return conflict_hold
      const blocked = applyJsonKeyMultiMerge(plan);
      assert.equal(blocked.status, 'conflict_hold');
      assert.deepEqual(blocked.unresolvedKeys, ['title']);

      // Resolving title via explicit resolution merges all 3 nodes cleanly
      const merged = applyJsonKeyMultiMerge(plan, {
        resolutions: { title: { nodeId: 'A' } },
      });
      assert.equal(merged.status, 'ok');
      assert.deepEqual(merged.mergedValue, {
        title: '拜访配置 · 方案 A',
        theme: {
          primary: '#0055ff',
          font: 'PingFang SC',
          compact: true,
        },
        tags: ['v1', 'confirmed'],
        delivery: {
          dryRun: false,
        },
      });
      // obsoleteFlag was cleanly deleted by Node B
      assert.equal(
        Object.prototype.hasOwnProperty.call(
          merged.mergedValue as Record<string, unknown>,
          'obsoleteFlag',
        ),
        false,
      );

      // Ancestor preference (`theme: 'A'`) overrides nested keys cleanly even when B/C edited them
      const planPref = planJsonKeyMultiMerge({
        baseText,
        nodeTexts: {
          node_a: nodeAText,
          node_b: nodeBText,
          node_c: nodeCText,
        },
        preferredNodeByKey: {
          title: 'node_b',
          theme: 'node_a',
        },
      });
      assert.equal(planPref.status, 'ok');
      assert.equal(planPref.conflictCount, 0);
      const mergedPref = applyJsonKeyMultiMerge(planPref);
      assert.equal(mergedPref.status, 'ok');
      const objPref = mergedPref.mergedValue as Record<string, unknown>;
      assert.equal(objPref.title, '拜访配置 · 方案 B');
      assert.deepEqual(objPref.theme, {
        primary: '#0055ff',
        font: 'Inter',
        compact: false,
      });
    });

    it('detects edit-vs-delete conflicts, type-change conflicts, and invalid JSON fail-closed', () => {
      // Edit vs delete conflict
      const editVsDelete = planJsonKeyMultiMerge({
        baseText: '{"a":{"x":1}}',
        nodeTexts: [
          { nodeId: 'nA', alias: 'A', text: '{"a":{"x":2}}' },
          { nodeId: 'nB', alias: 'B', text: '{}' },
        ],
      });
      assert.equal(editVsDelete.status, 'ok');
      assert.equal(editVsDelete.conflictCount, 1);
      assert.deepEqual(editVsDelete.conflictKeys, ['a.x']);

      // Plain object vs primitive type change conflict
      const typeConflict = planJsonKeyMultiMerge({
        baseText: '{"mode":{"fast":true}}',
        nodeTexts: [
          { nodeId: 'nA', alias: 'A', text: '{"mode":{"fast":false}}' },
          { nodeId: 'nB', alias: 'B', text: '{"mode":"disabled"}' },
        ],
      });
      assert.equal(typeConflict.status, 'ok');
      assert.equal(typeConflict.conflictCount, 1);
      assert.deepEqual(typeConflict.conflictKeys, ['mode']);

      // Malformed JSON fails closed
      const broken = planJsonKeyMultiMerge({
        baseText: '{"ok":true}',
        nodeTexts: [{ nodeId: 'nA', alias: 'A', text: '{broken json' }],
      });
      assert.equal(broken.status, 'invalid_json');
      assert.equal(broken.failedSources[0]?.source, 'nA');
    });
  });

  describe('3. planMarkdownSectionMultiMerge & applyMarkdownSectionMultiMerge', () => {
    it('merges distinct # / ## / ### sections across 3 nodes without false boundary conflicts, ignores # inside fenced code blocks, and preserves unmodified sections verbatim', () => {
      const baseMd = [
        '---',
        'doc: visit-brief',
        '---',
        '',
        '# 拜访说明',
        '',
        '请按以下时间表执行。',
        '',
        '```bash',
        '# 这是代码块里的注释，绝不能误判成标题',
        'echo "hello"',
        '```',
        '',
        '## 第一站：星辰智造',
        '',
        '- 到达时间：09:00',
        '- 入口：正门',
        '',
        '### 备忘细节',
        '',
        '提前十分钟联系前台。',
        '',
        '## 第二站：远航精密',
        '',
        '- 到达时间：11:00',
        '- 入口：东门',
        '',
      ].join('\n');

      // Verify parser does NOT split on `# 这是代码块里的注释` and round-trips losslessly
      const parsedSections = parseMarkdownSections(baseMd);
      assert.equal(parsedSections.map((s) => s.rawBlock).join(''), baseMd);
      assert.deepEqual(
        parsedSections.map((s) => s.sectionKey),
        [
          MARKDOWN_PREAMBLE_KEY,
          '# 拜访说明',
          '## 第一站：星辰智造',
          '### 备忘细节',
          '## 第二站：远航精密',
        ],
      );

      // Node A: edits `## 第一站：星辰智造` (09:30) and leaves everything else untouched
      const nodeAMd = baseMd.replace('- 到达时间：09:00', '- 到达时间：09:30');

      // Node B: edits `## 第二站：远航精密` (南门) AND appends a new `## 风险与兜底` section
      // (Notice appending a section adds a blank line after `## 第二站：远航精密`!)
      const nodeBMd =
        baseMd.replace('- 入口：东门', '- 入口：南门') +
        '\n## 风险与兜底\n\n如遇雨天改走地下通道。\n';

      // Node C: edits `### 备忘细节`
      const nodeCMd = baseMd.replace('提前十分钟联系前台。', '携带访客二维码并提前联系前台。');

      const plan = planMarkdownSectionMultiMerge({
        baseText: baseMd,
        nodeTexts: [
          { nodeId: 'node_a', alias: 'A', text: nodeAMd },
          { nodeId: 'node_b', alias: 'B', text: nodeBMd },
          { nodeId: 'node_c', alias: 'C', text: nodeCMd },
        ],
      });

      assert.equal(plan.status, 'ok');
      assert.equal(plan.conflictCount, 0);
      assert.deepEqual(plan.changedHeadings, [
        '## 第一站：星辰智造',
        '### 备忘细节',
        '## 第二站：远航精密',
        '## 风险与兜底',
      ]);

      const applied = applyMarkdownSectionMultiMerge(plan);
      assert.equal(applied.status, 'ok');

      // Unmodified preamble and `# 拜访说明` (including fenced code block!) are preserved verbatim
      assert.ok(applied.mergedText.includes('---\ndoc: visit-brief\n---\n'));
      assert.ok(
        applied.mergedText.includes(
          '```bash\n# 这是代码块里的注释，绝不能误判成标题\necho "hello"\n```',
        ),
      );
      // All 3 nodes' edits & new section are cleanly combined
      assert.ok(applied.mergedText.includes('- 到达时间：09:30'));
      assert.ok(applied.mergedText.includes('携带访客二维码并提前联系前台。'));
      assert.ok(applied.mergedText.includes('- 入口：南门'));
      assert.ok(applied.mergedText.includes('## 风险与兜底\n\n如遇雨天改走地下通道。\n'));
      // No glued headings (every `#`/`##`/`###` heading starts on its own line)
      assert.equal(/[^\n#]#{1,3} /.test(applied.mergedText), false);
    });

    it('handles section deletion, edit-vs-delete conflicts, duplicate headings, CRLF preservation, and selective checkboxes', () => {
      // Edit vs delete conflict + clean deletion
      const baseMd = '# 总览\r\n\r\n## 段落一\r\n\r\n原内容一\r\n\r\n## 段落二\r\n\r\n原内容二\r\n';
      const nodeAMd = '# 总览\r\n\r\n## 段落一\r\n\r\n修改一\r\n\r\n## 段落二\r\n\r\n原内容二\r\n';
      const nodeBMd = '# 总览\r\n\r\n'; // deleted both 段落一 and 段落二

      const plan = planMarkdownSectionMultiMerge({
        baseText: baseMd,
        nodeTexts: [
          { nodeId: 'nA', alias: 'A', text: nodeAMd },
          { nodeId: 'nB', alias: 'B', text: nodeBMd },
        ],
      });
      // 段落一: A edited, B deleted -> hold_conflict; 段落二: only B deleted -> clean_apply
      assert.equal(plan.conflictCount, 1);
      assert.deepEqual(plan.conflictHeadings, ['## 段落一']);
      const sec2 = plan.sections.find((s) => s.sectionKey === '## 段落二');
      assert.ok(sec2);
      assert.equal(sec2.outcome, 'clean_apply');
      assert.equal(sec2.chosenPresent, false);

      const applied = applyMarkdownSectionMultiMerge(plan, {
        resolutions: { '## 段落一': { nodeId: 'A' } },
      });
      assert.equal(applied.status, 'ok');
      assert.ok(applied.mergedText.includes('\r\n'));
      assert.ok(applied.mergedText.includes('修改一'));
      assert.equal(applied.mergedText.includes('段落二'), false);

      // Duplicate headings disambiguated deterministically
      const dupBase = '## 方案一\n\n### 注意事项\n\n细节 A\n\n## 方案二\n\n### 注意事项\n\n细节 B\n';
      const dupNodeA = dupBase.replace('细节 A', '细节 A-更新');
      const dupNodeB = dupBase.replace('细节 B', '细节 B-更新');
      const dupPlan = planMarkdownSectionMultiMerge({
        baseText: dupBase,
        nodeTexts: [
          { nodeId: 'nA', alias: 'A', text: dupNodeA },
          { nodeId: 'nB', alias: 'B', text: dupNodeB },
        ],
      });
      assert.equal(dupPlan.conflictCount, 0);
      const dupApplied = applyMarkdownSectionMultiMerge(dupPlan);
      assert.equal(dupApplied.status, 'ok');
      assert.ok(dupApplied.mergedText.includes('细节 A-更新'));
      assert.ok(dupApplied.mergedText.includes('细节 B-更新'));
    });

    it('holds conflicting edits on the same heading and resolves them via preferredNodeByHeading or explicit resolutions', () => {
      const baseMd = '# 方案\n\n## 步行路线\n\n正门 8 分钟\n\n## 总结\n\n初稿\n';
      const nodeAMd = '# 方案\n\n## 步行路线\n\n东门 5 分钟\n\n## 总结\n\n初稿\n';
      const nodeBMd = '# 方案\n\n## 步行路线\n\n楼后访客入口 3 分钟\n\n## 总结\n\n终稿\n';

      // Without preference -> conflict on `## 步行路线`
      const planConflict = planMarkdownSectionMultiMerge({
        baseText: baseMd,
        nodeTexts: [
          { nodeId: 'node_a', alias: 'A', text: nodeAMd },
          { nodeId: 'node_b', alias: 'B', text: nodeBMd },
        ],
      });
      assert.equal(planConflict.conflictCount, 1);
      assert.deepEqual(planConflict.conflictHeadings, ['## 步行路线']);

      const blocked = applyMarkdownSectionMultiMerge(planConflict);
      assert.equal(blocked.status, 'conflict_hold');
      assert.deepEqual(blocked.unresolvedHeadings, ['## 步行路线']);

      // With natural-language heading preference (plain title without `##`) -> resolves cleanly!
      const planPref = planMarkdownSectionMultiMerge({
        baseText: baseMd,
        nodeTexts: [
          { nodeId: 'node_a', alias: 'A', text: nodeAMd },
          { nodeId: 'node_b', alias: 'B', text: nodeBMd },
        ],
        preferredNodeByHeading: {
          步行路线: 'B',
        },
      });
      assert.equal(planPref.conflictCount, 0);

      const merged = applyMarkdownSectionMultiMerge(planPref);
      assert.equal(merged.status, 'ok');
      assert.ok(merged.mergedText.includes('楼后访客入口 3 分钟'));
      assert.ok(merged.mergedText.includes('终稿'));
      assert.equal(merged.mergedText.includes('东门 5 分钟'), false);

      // Unchanged merge reproduces exact Base bytes losslessly
      const noopPlan = planMarkdownSectionMultiMerge({
        baseText: baseMd,
        nodeTexts: [
          { nodeId: 'node_a', alias: 'A', text: baseMd },
          { nodeId: 'node_b', alias: 'B', text: baseMd },
        ],
      });
      assert.equal(noopPlan.hasChanges, false);
      const noopApplied = applyMarkdownSectionMultiMerge(noopPlan);
      assert.equal(noopApplied.status, 'ok');
      assert.equal(noopApplied.mergedText, baseMd);
    });
  });
});
