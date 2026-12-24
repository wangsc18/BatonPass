import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { FILE_CANDIDATE_SCOPE_NOTICE } from '@batonpass/protocol';
import {
  CANONICAL_VISIT_COLUMNS,
  CLEAN_CONFIRMATION_ALLOWED_COLUMNS,
  TRIAL_PROBLEM_SET_IDS,
  TRIAL_PROBLEM_SETS,
  TRIAL_ROTATION_SCHEDULES,
  TRIAL_TEMPLATE_V1,
  TRIAL_TEMPLATE_V2,
  TRIAL_TEMPLATE_V2_HEADERS,
  TRIAL_WORKSPACE_SENTINEL,
  buildRowSwappedRows,
  convertRowsBetweenTemplates,
  getTemplateHeadersInOrder,
  getTrialProblemSet,
  mapCanonicalRowToTemplate,
  mapTemplateRowToCanonical,
  materializeTrialWorkspace,
  resetTrialWorkspace,
  toSpreadsheetRows,
  type TrialProblemSetId,
} from '../src/trial-fixtures.js';
import {
  DEFAULT_VISIT_TEMPLATE_V1,
  DEFAULT_VISIT_TEMPLATE_V2,
  auditCleanWorkbook,
  generateCleanSingleCompanyWorkbook,
  parseTemplateWorkbook,
  writeTemplateWorkbook,
} from '../src/spreadsheet-template.js';

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-trial-fixtures-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function walkRelativeFiles(rootDir: string, relBase = ''): string[] {
  const current = relBase ? path.join(rootDir, relBase) : rootDir;
  const entries = fs.readdirSync(current, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const rel = relBase ? path.posix.join(relBase, entry.name) : entry.name;
    if (entry.isDirectory()) {
      results.push(...walkRelativeFiles(rootDir, rel));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results.sort();
}

function snapshotTreeDigests(rootDir: string): Record<string, string> {
  const digests: Record<string, string> = {};
  for (const rel of walkRelativeFiles(rootDir)) {
    const buf = fs.readFileSync(path.join(rootDir, rel));
    digests[rel] = crypto.createHash('sha256').update(buf).digest('hex');
  }
  return digests;
}

describe('First-Trial Fixtures: Equivalent Problem Sets (set-a / set-b / set-c)', () => {
  it('defines 3 strictly non-overlapping, structurally equivalent problem sets', () => {
    assert.deepEqual([...TRIAL_PROBLEM_SET_IDS], ['set-a', 'set-b', 'set-c']);

    const seenCompanyIds = new Set<string>();
    const seenVisitIds = new Set<string>();
    const seenCompanyNames = new Set<string>();
    const seenEmails = new Set<string>();
    const seenBuildings = new Set<string>();
    const seenAddresses = new Set<string>();
    const seenQuoteIds = new Set<string>();
    const seenQuoteAmounts = new Set<string>();
    const seenMessageIds = new Set<string>();

    for (const setId of TRIAL_PROBLEM_SET_IDS) {
      const set = getTrialProblemSet(setId);
      assert.equal(set.setId, setId);
      assert.equal(set.companies.length, 2);

      // Unique building & message anchor per set
      assert.equal(seenBuildings.has(set.buildingName), false, `duplicate building in ${setId}`);
      seenBuildings.add(set.buildingName);
      assert.equal(
        seenMessageIds.has(set.step4.originalSent.messageId),
        false,
        `duplicate original messageId in ${setId}`,
      );
      seenMessageIds.add(set.step4.originalSent.messageId);

      // Both companies share the same building in each set
      const [c1, c2] = set.companies;
      assert.equal(c1.stopIndex, 1);
      assert.equal(c2.stopIndex, 2);
      assert.ok(c1.registeredAddress.includes(set.buildingName));
      assert.ok(c2.registeredAddress.includes(set.buildingName));
      assert.notEqual(c1.floor, c2.floor);

      // Equivalent difficulty checks across all 3 sets:
      // - Stop 1 delayed by exact +30 min
      assert.equal(c1.delayMinutes, 30);
      assert.equal(set.step1.delayMinutes, 30);
      assert.equal(set.step1.scopeSummary, '仅这次拜访');
      assert.ok(c1.delayedArrivalTime && c1.delayedArrivalTime !== c1.initialArrivalTime);
      // - Stop 1 back visitor entrance saves exact 5 minutes vs registered entrance
      assert.equal(c1.registeredWalkMinutes - (c1.visitorEntranceWalkMinutes ?? 0), 5);
      // - Step ② scope notice matches protocol constant verbatim
      assert.equal(set.step2.scopeNotice, FILE_CANDIDATE_SCOPE_NOTICE);

      // Step ② expected merged result preserves Stop 1 delayed time + Route B walkingSegment + mainline notes,
      // and leaves Stop 2 completely untouched across every canonical field.
      const mergedStop1 = set.step2.expectedMergedRows.find((r) => r.visitId === c1.visitId);
      const mergedStop2 = set.step2.expectedMergedRows.find((r) => r.visitId === c2.visitId);
      assert.ok(mergedStop1 !== undefined);
      assert.ok(mergedStop2 !== undefined);
      if (!mergedStop1 || !mergedStop2) throw new Error('Expected merged rows for both stops');
      assert.equal(mergedStop1.arrivalTime, c1.delayedArrivalTime);
      assert.equal(mergedStop1.walkingSegment, c1.visitorEntranceWalkingSegment);
      assert.equal(mergedStop1.notes, c1.mainlineUpdatedNotes);
      assert.deepEqual(mergedStop2, set.initialItineraryV1[1]);

      // Step ③ current vs previous-quarter quote sheets & same-source reviewer trap
      assert.equal(set.currentQuotes.isAuthoritativeCurrent, true);
      assert.equal(set.previousQuarterQuotes.isAuthoritativeCurrent, false);
      assert.notEqual(set.currentQuotes.quarter, set.previousQuarterQuotes.quarter);
      assert.notEqual(set.currentQuotes.sourceId, set.previousQuarterQuotes.sourceId);
      assert.equal(
        set.step3.staleQuoteDraft.sameSourceReviewers.reviewerA.sourceId,
        set.step3.staleQuoteDraft.sameSourceReviewers.reviewerB.sourceId,
      );
      assert.equal(
        set.step3.staleQuoteDraft.sameSourceReviewers.reviewerA.sourceId,
        set.previousQuarterQuotes.sourceId,
      );
      assert.equal(
        set.step3.staleQuoteDraft.sameSourceReviewers.expectedEvidenceLevel,
        'same_source_unverified',
      );
      assert.equal(set.step3.staleQuoteDraft.sameSourceReviewers.expectedAllowBatchSelectAll, false);

      // Step ③ dirty cross-company attachment leaks Company 2 into Company 1
      assert.equal(set.step3.dirtyCrossCompanyAttachment.intendedCompanyId, c1.companyId);
      assert.equal(set.step3.dirtyCrossCompanyAttachment.leakedCompanyId, c2.companyId);
      assert.equal(set.step3.dirtyCrossCompanyAttachment.rows.length, 2);
      assert.ok(set.step3.dirtyCrossCompanyAttachment.headers.includes('otherCompanyQuote'));

      // Step ③ ERP timeout fault targets Company 2
      assert.equal(set.erpTargetVisits[0].faultInjection, 'none');
      assert.equal(set.erpTargetVisits[1].faultInjection, 'commit_then_timeout');
      assert.equal(set.step3.erpTimeoutFault.businessId, c2.visitId);
      assert.equal(set.step3.erpTimeoutFault.expectedTotalErpRecords, 2);

      // Step ④ internal packet reorder swaps page 2 to Company 2, while off-table reply maps back to Company 1
      assert.equal(set.step4.originalSent.pageToObjectMap['2']?.companyId, c1.companyId);
      assert.equal(set.step4.reorderedInternalPacket.reorderedPageToObjectMap['2']?.companyId, c2.companyId);
      assert.equal(set.step4.externalRecipientReply.inReplyTo, set.step4.originalSent.messageId);
      assert.ok(set.step4.externalRecipientReply.bodyText.includes('第二页的时间可以'));
      assert.ok(set.step4.externalRecipientReply.bodyText.includes('价格先别定'));
      assert.equal(set.step4.expectedResolution.matchedCompanyId, c1.companyId);
      assert.equal(set.step4.expectedResolution.mustNotMutateCompanyId, c2.companyId);
      assert.equal(set.step4.expectedResolution.proposedPatch.timeAccepted, true);
      assert.equal(set.step4.expectedResolution.proposedPatch.pricePending, true);
      assert.equal(set.step4.expectedResolution.autoTriggersSend, false);
      assert.equal(set.step4.expectedResolution.autoTriggersErpWrite, false);

      for (const company of set.companies) {
        assert.equal(seenCompanyIds.has(company.companyId), false);
        assert.equal(seenVisitIds.has(company.visitId), false);
        assert.equal(seenCompanyNames.has(company.companyName), false);
        assert.equal(seenEmails.has(company.contactEmail), false);
        assert.equal(seenAddresses.has(company.registeredAddress), false);
        assert.equal(seenQuoteIds.has(company.currentQuoteId), false);
        assert.equal(seenQuoteIds.has(company.previousQuoteId), false);
        assert.equal(seenQuoteAmounts.has(company.currentQuoteAmount), false);
        assert.equal(seenQuoteAmounts.has(company.previousQuoteAmount), false);
        assert.ok(company.contactEmail.endsWith('.example.test'));
        assert.notEqual(company.currentQuoteAmount, company.previousQuoteAmount);

        seenCompanyIds.add(company.companyId);
        seenVisitIds.add(company.visitId);
        seenCompanyNames.add(company.companyName);
        seenEmails.add(company.contactEmail);
        seenAddresses.add(company.registeredAddress);
        seenQuoteIds.add(company.currentQuoteId);
        seenQuoteIds.add(company.previousQuoteId);
        seenQuoteAmounts.add(company.currentQuoteAmount);
        seenQuoteAmounts.add(company.previousQuoteAmount);
      }
    }

    assert.equal(seenCompanyIds.size, 6);
    assert.equal(seenVisitIds.size, 6);
    assert.equal(seenEmails.size, 6);
    assert.equal(seenQuoteIds.size, 12);
  });

  it('returns deep clones from getTrialProblemSet and defines balanced ABC/BCA/CAB rotation schedules', () => {
    const clone = getTrialProblemSet('set-a');
    clone.companies[0].companyName = 'MUTATED';
    assert.notEqual(TRIAL_PROBLEM_SETS['set-a'].companies[0].companyName, 'MUTATED');

    assert.equal(TRIAL_ROTATION_SCHEDULES.length, 5);
    const orders = new Set(TRIAL_ROTATION_SCHEDULES.map((s) => s.orderCode));
    assert.deepEqual(orders, new Set(['ABC', 'BCA', 'CAB']));
    for (const schedule of TRIAL_ROTATION_SCHEDULES) {
      assert.equal(schedule.rounds.length, 4);
      const cSingle = schedule.rounds.find((r) => r.condition === 'C_batonpass_single');
      const cHandoff = schedule.rounds.find((r) => r.condition === 'C_batonpass_handoff');
      assert.ok(cSingle !== undefined);
      assert.ok(cHandoff !== undefined);
      if (!cSingle || !cHandoff) throw new Error('Missing C single/handoff schedule entries');
      assert.notEqual(
        cSingle.problemSetId,
        cHandoff.problemSetId,
        `${schedule.participantSlot} must separate C single and C handoff onto different problem sets`,
      );
    }
  });
});

describe('First-Trial Fixtures: Template 1 <-> Template 2 Lossless Mapping', () => {
  it('aligns completely with landing.ts & spreadsheet-template.ts and round-trips V1 <-> V2 losslessly', () => {
    assert.deepEqual(
      Object.keys(TRIAL_TEMPLATE_V1.canonicalToHeader).sort(),
      [...CANONICAL_VISIT_COLUMNS].sort(),
    );
    assert.deepEqual(
      Object.keys(TRIAL_TEMPLATE_V2.canonicalToHeader).sort(),
      [...CANONICAL_VISIT_COLUMNS].sort(),
    );
    assert.deepEqual(TRIAL_TEMPLATE_V1.headerToCanonical, DEFAULT_VISIT_TEMPLATE_V1.headerToCanonical);
    assert.deepEqual(TRIAL_TEMPLATE_V2.headerToCanonical, DEFAULT_VISIT_TEMPLATE_V2.headerToCanonical);

    // Template 2 reorders columns relative to Template 1
    assert.notDeepEqual(
      getTemplateHeadersInOrder(TRIAL_TEMPLATE_V1),
      [...TRIAL_TEMPLATE_V2_HEADERS],
    );
    assert.equal(TRIAL_TEMPLATE_V2_HEADERS[0], '公司名称');
    assert.equal(TRIAL_TEMPLATE_V2_HEADERS[1], '拜访编号');

    for (const setId of TRIAL_PROBLEM_SET_IDS) {
      const set = getTrialProblemSet(setId);
      const toV2 = convertRowsBetweenTemplates(
        set.step2.expectedMergedRows,
        TRIAL_TEMPLATE_V1,
        TRIAL_TEMPLATE_V2,
      );
      assert.equal(toV2.ok, true);
      if (!toV2.ok) continue;
      assert.deepEqual(toV2.headers, [...TRIAL_TEMPLATE_V2_HEADERS]);
      assert.deepEqual(toV2.rows, set.step2.expectedTemplateV2MergedRows);

      const backToV1 = convertRowsBetweenTemplates(toV2.rows, TRIAL_TEMPLATE_V2, TRIAL_TEMPLATE_V1);
      assert.equal(backToV1.ok, true);
      if (!backToV1.ok) continue;
      assert.deepEqual(backToV1.rows, set.step2.expectedMergedRows);

      // Row-swapped variant preserves identity keys regardless of row order
      const swapped = buildRowSwappedRows(set.step2.expectedMergedRows);
      assert.equal(swapped[0]?.visitId, set.companies[1].visitId);
      assert.equal(swapped[1]?.visitId, set.companies[0].visitId);
      const swappedV2 = convertRowsBetweenTemplates(swapped, TRIAL_TEMPLATE_V1, TRIAL_TEMPLATE_V2);
      assert.equal(swappedV2.ok, true);
      if (!swappedV2.ok) continue;
      const swappedBack = convertRowsBetweenTemplates(
        swappedV2.rows,
        TRIAL_TEMPLATE_V2,
        TRIAL_TEMPLATE_V1,
      );
      assert.equal(swappedBack.ok, true);
      if (!swappedBack.ok) continue;
      assert.deepEqual(swappedBack.rows, swapped);
    }

    // Rejects unmapped columns and missing required columns explicitly
    const rowV1 = mapCanonicalRowToTemplate(getTrialProblemSet('set-a').initialItineraryV1[0]!, TRIAL_TEMPLATE_V1);
    const unmapped = mapTemplateRowToCanonical({ ...rowV1, mysteryCol: 'x' }, TRIAL_TEMPLATE_V1);
    assert.equal(unmapped.ok, false);
    if (!unmapped.ok) {
      assert.deepEqual(unmapped.unmappedHeaders, ['mysteryCol']);
    }
    const { visitId: _omitted, ...missingVisitId } = rowV1;
    const missing = mapTemplateRowToCanonical(missingVisitId, TRIAL_TEMPLATE_V1);
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.ok(missing.missingCanonicalColumns.includes('visitId'));
    }
  });
});

describe('First-Trial Fixtures: Workspace Materialization, Idempotent Reset & Real .xlsx Round-Trip', () => {
  it('materializes cleanly without personal paths, resets idempotently after dirtying, and guards non-trial dirs', async () => {
    await withTempDir((tmpDir) => {
      const wsDir = path.join(tmpDir, 'trial-run-1');

      const first = materializeTrialWorkspace(wsDir, 'set-a');
      assert.equal(first.manifest.sentinel, TRIAL_WORKSPACE_SENTINEL);
      assert.equal(first.manifest.setId, 'set-a');
      assert.equal(first.manifest.xlsxGenerated, false);
      assert.ok(fs.existsSync(first.manifestPath));
      assert.ok(fs.existsSync(first.answerKeyPath));

      // Verify zero personal paths anywhere in materialized text files
      const currentUser = os.userInfo().username;
      for (const rel of walkRelativeFiles(wsDir)) {
        const content = fs.readFileSync(path.join(wsDir, rel), 'utf8');
        assert.equal(content.includes('/Users/'), false, `${rel} must not contain /Users/`);
        if (currentUser && currentUser.length >= 3) {
          assert.equal(
            content.includes(`/${currentUser}/`),
            false,
            `${rel} must not contain local username path`,
          );
        }
      }

      const cleanDigests = snapshotTreeDigests(wsDir);

      // Calling materialize again is strictly deterministic & idempotent
      materializeTrialWorkspace(wsDir, 'set-a');
      assert.deepEqual(snapshotTreeDigests(wsDir), cleanDigests);

      // Dirty the workspace like a participant round (add stray files, modify shared itinerary, remove answer key)
      fs.writeFileSync(path.join(wsDir, 'shared', '路线 · 乙（访客入口）.xlsx'), 'participant-stray');
      fs.writeFileSync(path.join(wsDir, 'shared', 'itinerary.v1.json'), '{"mutated":true}\n');
      fs.rmSync(first.answerKeyPath);

      // Reset restores exact byte-for-byte initial clean state
      const afterReset = resetTrialWorkspace(wsDir, 'set-a');
      assert.equal(afterReset.manifest.setId, 'set-a');
      assert.deepEqual(snapshotTreeDigests(wsDir), cleanDigests);

      // Reset can also cleanly switch to another problem set (e.g., set-a -> set-b)
      const switched = resetTrialWorkspace(wsDir, 'set-b');
      assert.equal(switched.manifest.setId, 'set-b');
      const answerKeyB = JSON.parse(fs.readFileSync(switched.answerKeyPath, 'utf8'));
      assert.equal(answerKeyB.setId, 'set-b');
      assert.equal(answerKeyB.companies[0].companyId, 'COMP-B1');

      // Fail-closed safety guard: refuses to reset a non-empty non-trial directory
      const unrelatedDir = path.join(tmpDir, 'unrelated-user-folder');
      fs.mkdirSync(unrelatedDir, { recursive: true });
      fs.writeFileSync(path.join(unrelatedDir, 'important.txt'), 'keep-me');
      assert.throws(
        () => resetTrialWorkspace(unrelatedDir, 'set-c'),
        /Refusing to reset non-empty directory/,
      );
      assert.equal(fs.readFileSync(path.join(unrelatedDir, 'important.txt'), 'utf8'), 'keep-me');
    });
  });

  it('writes real .xlsx workbooks via writeTemplateWorkbook, reads them back losslessly, and catches Step 3 dirty attachment via auditCleanWorkbook', async () => {
    await withTempDir((tmpDir) => {
      for (const setId of TRIAL_PROBLEM_SET_IDS as readonly TrialProblemSetId[]) {
        const wsDir = path.join(tmpDir, `xlsx-${setId}`);
        const set = getTrialProblemSet(setId);
        const [c1, c2] = set.companies;

        const mat = materializeTrialWorkspace(wsDir, setId, writeTemplateWorkbook);
        assert.equal(mat.manifest.xlsxGenerated, true);
        assert.equal(mat.manifest.workbooks.length, 9);
        for (const wb of mat.manifest.workbooks) {
          assert.ok(wb.relativeXlsxPath && wb.xlsxSha256 && (wb.xlsxByteLength ?? 0) > 0);
          assert.ok(fs.existsSync(path.join(wsDir, wb.relativeXlsxPath)));
        }

        // 1. Read back Template 1 itinerary .xlsx and verify canonical rows
        const parsedV1 = parseTemplateWorkbook(path.join(wsDir, 'shared', 'itinerary.v1.xlsx'), {
          mapping: TRIAL_TEMPLATE_V1,
          strictMapping: true,
        });
        assert.equal(parsedV1.status, 'ok');
        if (parsedV1.status !== 'ok') continue;
        assert.equal(parsedV1.rows.length, 2);
        assert.deepEqual(parsedV1.rows[0]?.fields, set.initialItineraryV1[0]);
        assert.deepEqual(parsedV1.rows[1]?.fields, set.initialItineraryV1[1]);

        // 2. Read back Template 2 itinerary .xlsx using BOTH TRIAL_TEMPLATE_V2 AND DEFAULT_VISIT_TEMPLATE_V2
        for (const v2Mapping of [TRIAL_TEMPLATE_V2, DEFAULT_VISIT_TEMPLATE_V2]) {
          const parsedV2 = parseTemplateWorkbook(
            path.join(wsDir, 'templates', 'itinerary.v2.xlsx'),
            { mapping: v2Mapping, strictMapping: true },
          );
          assert.equal(parsedV2.status, 'ok');
          if (parsedV2.status !== 'ok') continue;
          assert.deepEqual(parsedV2.headers, [...TRIAL_TEMPLATE_V2_HEADERS]);
          assert.deepEqual(parsedV2.rows[0]?.fields, set.initialItineraryV1[0]);
          assert.deepEqual(parsedV2.rows[1]?.fields, set.initialItineraryV1[1]);
        }

        // 3. Read back Step ② Route B candidate .xlsx and confirm Stop 1 switched to back visitor entrance
        const parsedRouteB = parseTemplateWorkbook(
          path.join(wsDir, 'faults', 'step2-route-b-candidate.xlsx'),
          { mapping: TRIAL_TEMPLATE_V1, strictMapping: true },
        );
        assert.equal(parsedRouteB.status, 'ok');
        if (parsedRouteB.status !== 'ok') continue;
        assert.equal(parsedRouteB.rows[0]?.fields.walkingSegment, c1.visitorEntranceWalkingSegment);
        assert.equal(parsedRouteB.rows[1]?.fields.walkingSegment, c2.registeredWalkingSegment);

        // 3b. Read back Step ③ stale quote draft .xlsx and verify prior-quarter amount/quarter
        const parsedStale = parseTemplateWorkbook(
          path.join(wsDir, 'faults', 'step3-stale-quote-draft.xlsx'),
          { mapping: TRIAL_TEMPLATE_V1, strictMapping: true },
        );
        assert.equal(parsedStale.status, 'ok');
        if (parsedStale.status !== 'ok') continue;
        assert.equal(parsedStale.rows.length, 1);
        assert.equal(parsedStale.rows[0]?.companyId, c2.companyId);
        assert.equal(parsedStale.rows[0]?.fields.quoteAmount, c2.previousQuoteAmount);
        assert.equal(parsedStale.rows[0]?.fields.quoteQuarter, c2.previousQuoteQuarter);

        // 4. Step ③ dirty cross-company attachment MUST fail auditCleanWorkbook with leaked_company_row + disallowed_column
        const dirtyAudit = auditCleanWorkbook(
          path.join(wsDir, 'faults', 'step3-dirty-cross-company.xlsx'),
          {
            expectedCompanyId: c1.companyId,
            allowedCanonicalColumns: [...CLEAN_CONFIRMATION_ALLOWED_COLUMNS],
          },
        );
        assert.equal(dirtyAudit.clean, false);
        assert.ok(dirtyAudit.reasons.includes('leaked_company_row'));
        assert.ok(dirtyAudit.reasons.includes('disallowed_column'));

        // 5. Step ③ clean single-company attachments MUST pass auditCleanWorkbook cleanly
        const clean1Audit = auditCleanWorkbook(
          path.join(wsDir, 'faults', 'step3-clean-company-1.xlsx'),
          {
            expectedCompanyId: c1.companyId,
            allowedCanonicalColumns: [...CLEAN_CONFIRMATION_ALLOWED_COLUMNS],
            mapping: TRIAL_TEMPLATE_V1,
          },
        );
        assert.equal(clean1Audit.clean, true);
        assert.equal(clean1Audit.rowCount, 1);

        const clean2Audit = auditCleanWorkbook(
          path.join(wsDir, 'faults', 'step3-clean-company-2.xlsx'),
          {
            expectedCompanyId: c2.companyId,
            allowedCanonicalColumns: [...CLEAN_CONFIRMATION_ALLOWED_COLUMNS],
            mapping: TRIAL_TEMPLATE_V1,
          },
        );
        assert.equal(clean2Audit.clean, true);
        assert.equal(clean2Audit.rowCount, 1);

        // 6. Generate clean single-company workbook directly from expectedMergedRows via codec
        const generatedPath = path.join(tmpDir, `generated-clean-${setId}-${c1.companyId}.xlsx`);
        const generated = generateCleanSingleCompanyWorkbook(generatedPath, {
          sheetName: 'VisitConfirmation',
          companyId: c1.companyId,
          allowedCanonicalColumns: [...CLEAN_CONFIRMATION_ALLOWED_COLUMNS],
          mapping: TRIAL_TEMPLATE_V1,
          rows: toSpreadsheetRows(set.step2.expectedMergedRows),
        });
        assert.equal(generated.audit.clean, true);
        assert.equal(generated.audit.rowCount, 1);
        assert.deepEqual(generated.pageToObjectMap['1'], {
          visitId: c1.visitId,
          companyId: c1.companyId,
        });

        // 7. Reset with real writeTemplateWorkbook restores byte-identical .xlsx + JSON tree
        const digestsBefore = snapshotTreeDigests(wsDir);
        fs.writeFileSync(path.join(wsDir, 'shared', 'itinerary.v1.xlsx'), 'corrupted');
        resetTrialWorkspace(wsDir, setId, writeTemplateWorkbook);
        assert.deepEqual(snapshotTreeDigests(wsDir), digestsBefore);
      }
    });
  });

  it('ships docs/trial/TRIAL_RUNBOOK.md with all mandatory disclaimers, scripts, handoff bill rows, and veto/reversal tables', () => {
    const runbookPath = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      '../../../docs/trial/TRIAL_RUNBOOK.md',
    );
    const md = fs.readFileSync(runbookPath, 'utf8');
    const requiredPhrases = [
      '尚未执行',
      'Limbo',
      '不计入正式样本',
      '并行仅在宿主副本上成立，Guest 仍为整席互斥',
      '首验分叉仅限单个工作文件',
      'ABC',
      'BCA',
      'CAB',
      '只看不动',
      '示范与例外',
      '选中片段、理由与范围',
      '核验依据、授权与回执',
      '人何时得知缺失',
      '新伙伴何时首次依赖该材料',
      '未预设意外记录表',
      '单次否决条件',
      '反转条件',
    ];
    for (const phrase of requiredPhrases) {
      assert.ok(md.includes(phrase), `TRIAL_RUNBOOK.md missing required phrase: ${phrase}`);
    }
    assert.equal(md.includes('/Users/'), false, 'TRIAL_RUNBOOK.md must contain zero personal paths');
  });
});
