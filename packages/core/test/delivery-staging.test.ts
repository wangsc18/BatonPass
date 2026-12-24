import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DeliveryStagingError,
  DeliveryStagingManager,
  computeDeliveryCanonicalDigest,
  createLoopbackErpDispatchAdapter,
  createLoopbackErpVerificationClient,
  createLoopbackSmtpDispatchAdapter,
  createLoopbackSmtpVerificationClient,
  fetchLoopbackSmtpReplies,
  getExitManifest,
  type ErpDispatchAdapter,
  type SmtpDispatchAdapter,
} from '../src/delivery-staging.js';
import { DurableOperationLog } from '../src/operation-log.js';
import {
  DEFAULT_VISIT_TEMPLATE_V1,
  auditCleanWorkbook,
  buildTemplateWorkbookBuffer,
  buildZipBuffer,
  generateCleanSingleCompanyWorkbook,
  readZipBuffer,
  writeTemplateWorkbook,
  type SpreadsheetRow,
} from '../src/spreadsheet-template.js';
import { LoopbackDemoErpServer } from '../src/test-erp-server.js';
import { LoopbackTestSmtpServer } from '../src/test-smtp-server.js';

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function withTempDir<T>(
  prefix: string,
  fn: (dir: string) => Promise<T> | T,
): Promise<T> {
  const dir = fs.mkdtempSync(path.join(process.cwd(), `.bp-${prefix}-`));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function postLoopbackJson(urlStr: string, payload: unknown): Promise<{ statusCode: number; body: unknown }> {
  const url = new URL(urlStr);
  const data = Buffer.from(JSON.stringify(payload), 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(data.length),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            statusCode: res.statusCode ?? 0,
            body: text ? JSON.parse(text) : null,
          });
        });
      },
    );
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function makeSampleRows(): SpreadsheetRow[] {
  return [
    {
      visitId: 'V17',
      companyId: 'COMP-A',
      originalRowNumber: 2,
      fields: {
        companyName: '星辰精密制造',
        arrivalTime: '09:30',
        walkingSegment: '楼后访客入口步行 3 分钟',
        address: '高新南路 88 号 B 座',
        notes: '带访客证',
        quoteAmount: '128000',
        quoteQuarter: '2026Q4',
      },
    },
    {
      visitId: 'V18',
      companyId: 'COMP-B',
      originalRowNumber: 3,
      fields: {
        companyName: '海岳工业材料',
        arrivalTime: '14:00',
        walkingSegment: '正门步行 5 分钟',
        address: '高新南路 88 号 A 座',
        notes: '前台换证',
        quoteAmount: '96500',
        quoteQuarter: '2026Q4',
      },
    },
  ];
}

const CLEAN_ALLOWED_FIELDS = [
  'visitId',
  'companyId',
  'companyName',
  'arrivalTime',
  'walkingSegment',
  'address',
  'notes',
];

describe('M3 DeliveryStagingManager: Exit Manifest, Frozen State Machine, Independent Verification & Reply-to-Original', () => {
  it('declares controlled vs out-of-scope exits, blocks non-127.0.0.1 / Caches paths, and refuses to mark out-of-scope channels as previewed', async () => {
    await withTempDir('m3-manifest', async (tmpDir) => {
      const stagingDir = path.join(tmpDir, 'private-staging');
      const manager = new DeliveryStagingManager({
        stagingDir,
        endpoints: {
          smtpEndpoint: 'smtp://127.0.0.1:2525',
          erpEndpoint: 'http://127.0.0.1:4390',
        },
      });

      const manifest = manager.getExitManifest();
      assert.deepEqual(
        manifest.controlledExits.map((c) => c.channel),
        ['test_smtp_host_adapter', 'demo_erp_host_adapter'],
      );
      for (const exit of manifest.controlledExits) {
        assert.equal(exit.previewable, true);
        assert.equal(exit.hostExecuted, true);
      }
      assert.deepEqual(
        manifest.outOfScopeExits.map((c) => c.channel),
        ['vm_arbitrary_outbound', 'external_client_host_tools', 'web_seat_submission'],
      );
      for (const oos of manifest.outOfScopeExits) {
        assert.equal(oos.previewable, false);
        assert.ok(oos.notice.includes('不在预演范围'));
      }

      // Refuse non-loopback endpoints
      assert.throws(
        () => getExitManifest({ smtpEndpoint: 'smtp://mail.example.com:25' }),
        (err: unknown) => err instanceof DeliveryStagingError && err.code === 'NON_LOOPBACK_ENDPOINT',
      );
      assert.throws(
        () => getExitManifest({ erpEndpoint: 'http://0.0.0.0:4390' }),
        (err: unknown) => err instanceof DeliveryStagingError && err.code === 'NON_LOOPBACK_ENDPOINT',
      );
      assert.throws(
        () => createLoopbackSmtpDispatchAdapter({ host: 'localhost', port: 2525 }),
        (err: unknown) => err instanceof DeliveryStagingError && err.code === 'NON_LOOPBACK_ENDPOINT',
      );
      assert.throws(
        () =>
          manager.stageErpItem({
            batchId: 'b-bad',
            companyId: 'COMP-A',
            visitId: 'V17',
            evidenceLevel: 'independently_verified',
            environment: 'demo',
            endpointUrl: 'http://192.168.1.10:8080/api/visits',
            businessId: 'V17',
            fieldsToWrite: { arrivalTime: '09:30' },
          }),
        (err: unknown) => err instanceof DeliveryStagingError && err.code === 'NON_LOOPBACK_ENDPOINT',
      );

      // Refuse Caches directory for persistent staging
      assert.throws(
        () => new DeliveryStagingManager({ stagingDir: path.join(tmpDir, 'Library', 'Caches', 'bp') }),
        (err: unknown) => err instanceof DeliveryStagingError && err.code === 'CACHES_DIR_FORBIDDEN',
      );

      // Out-of-scope channels MUST stay `out_of_preview_scope` and NEVER enter preview/batch/dispatch
      const oosChannels = [
        'vm_arbitrary_outbound',
        'external_client_host_tools',
        'web_seat_submission',
        'unlisted_browser_webhook',
      ];
      for (const ch of oosChannels) {
        const rec = manager.recordOutOfScopeAction({
          batchId: 'batch-oos',
          channel: ch,
          companyId: 'COMP-A',
          visitId: 'V17',
          evidenceLevel: 'independently_verified',
          description: `attempted action on ${ch}`,
        });
        assert.equal(rec.status, 'out_of_preview_scope');
        assert.equal(rec.allowBatchSelectAll, false);

        assert.throws(
          () => manager.previewItem(rec.itemId),
          (err: unknown) => err instanceof DeliveryStagingError && err.code === 'OUT_OF_PREVIEW_SCOPE',
        );
        assert.throws(
          () => manager.approveItem(rec.itemId, { scopeSummary: 'try approve' }),
          (err: unknown) => err instanceof DeliveryStagingError && err.code === 'OUT_OF_PREVIEW_SCOPE',
        );
        await assert.rejects(
          () => manager.dispatchItem(rec.itemId),
          (err: unknown) => err instanceof DeliveryStagingError && err.code === 'OUT_OF_PREVIEW_SCOPE',
        );
        await assert.rejects(
          () => manager.verifyDeliveryItem(rec.itemId),
          (err: unknown) => err instanceof DeliveryStagingError && err.code === 'OUT_OF_PREVIEW_SCOPE',
        );

        // Status MUST remain `out_of_preview_scope`
        assert.equal(manager.getItem(rec.itemId)?.status, 'out_of_preview_scope');
      }

      const batchSel = manager.selectBatchForApproval('batch-oos');
      assert.equal(batchSel.eligibleItemIds.length, 0);
      assert.equal(batchSel.excluded.length, oosChannels.length);

      // Verify private 0o700 / 0o600 permissions and reload persistence
      assert.equal(fs.lstatSync(stagingDir).mode & 0o777, 0o700);
      assert.equal(fs.lstatSync(manager.getStatePath()).mode & 0o777, 0o600);

      const reloaded = new DeliveryStagingManager({ stagingDir });
      assert.equal(reloaded.listItems({ batchId: 'batch-oos' }).length, oosChannels.length);
      for (const it of reloaded.listItems({ batchId: 'batch-oos' })) {
        assert.equal(it.status, 'out_of_preview_scope');
        assert.equal(it.allowBatchSelectAll, false);
      }
    });
  });

  it('excludes same_source_unverified / missing_evidence / stale_evidence from batch select-all, and explicit manual override NEVER upgrades evidenceLevel', async () => {
    await withTempDir('m3-evidence', async (tmpDir) => {
      const stagingDir = path.join(tmpDir, 'staging');
      const manager = new DeliveryStagingManager({ stagingDir });

      const mkErp = (
        itemId: string,
        evidenceLevel:
          | 'independently_verified'
          | 'same_source_unverified'
          | 'missing_evidence'
          | 'stale_evidence',
      ) =>
        manager.stageErpItem({
          itemId,
          batchId: 'batch-evidence',
          companyId: 'COMP-A',
          visitId: 'V17',
          evidenceLevel,
          evidenceNotes: `note for ${evidenceLevel}`,
          environment: 'demo-local',
          endpointUrl: 'http://127.0.0.1:4390/api/visits',
          businessId: `BIZ-${itemId}`,
          fieldsToWrite: { arrivalTime: '09:30' },
        });

      const verifiedItem = mkErp('ev-ok', 'independently_verified');
      const sameSourceItem = mkErp('ev-same-src', 'same_source_unverified');
      const missingItem = mkErp('ev-missing', 'missing_evidence');
      const staleItem = mkErp('ev-stale', 'stale_evidence');

      assert.equal(verifiedItem.allowBatchSelectAll, true);
      assert.equal(sameSourceItem.allowBatchSelectAll, false);
      assert.equal(missingItem.allowBatchSelectAll, false);
      assert.equal(staleItem.allowBatchSelectAll, false);

      // Cannot approve directly from `staged` without previewing first
      assert.throws(
        () => manager.approveItem(verifiedItem.itemId, { scopeSummary: 'skip preview' }),
        (err: unknown) => err instanceof DeliveryStagingError && err.code === 'INVALID_TRANSITION',
      );

      // Preview all four
      const pVerified = manager.previewItem(verifiedItem.itemId);
      const pSameSource = manager.previewItem(sameSourceItem.itemId);
      manager.previewItem(missingItem.itemId);
      manager.previewItem(staleItem.itemId);

      assert.equal(pVerified.canApproveViaBatchSelectAll, true);
      assert.equal(pVerified.requiresExplicitUnverifiedOverride, false);
      assert.equal(pSameSource.canApproveViaBatchSelectAll, false);
      assert.equal(pSameSource.requiresExplicitUnverifiedOverride, true);

      // Batch Select-All MUST approve ONLY `independently_verified` and skip all 3 unverified items
      const batchResult = manager.approveBatchSelectedAll('batch-evidence', {
        scopeSummary: '批量放行已独立核实项',
        grantGeneration: 3,
      });
      assert.deepEqual(batchResult.approvedItemIds, ['ev-ok']);
      assert.deepEqual(
        batchResult.skipped.map((s) => s.itemId).sort(),
        ['ev-missing', 'ev-same-src', 'ev-stale'],
      );
      assert.equal(manager.getItem('ev-ok')?.status, 'approved');
      assert.equal(manager.getItem('ev-same-src')?.status, 'previewed');

      // Individual approval of `same_source_unverified` WITHOUT explicit override MUST fail
      assert.throws(
        () =>
          manager.approveItem('ev-same-src', {
            scopeSummary: '尝试无覆盖确认同源旧报价',
          }),
        (err: unknown) =>
          err instanceof DeliveryStagingError &&
          err.code === 'UNVERIFIED_EVIDENCE_REQUIRES_EXPLICIT_OVERRIDE',
      );

      // Individual manual approval WITH `explicitOverrideUnverified: true` succeeds,
      // AND MUST NEVER rewrite `evidenceLevel` to `independently_verified`!
      const manuallyApproved = manager.approveItem('ev-same-src', {
        scopeSummary: '人工逐项核对同源旧报价并显式确认放行',
        explicitOverrideUnverified: true,
        grantGeneration: 3,
      });
      assert.equal(manuallyApproved.status, 'approved');
      assert.equal(manuallyApproved.approvalAnchor?.explicitOverrideUnverified, true);
      assert.equal(manuallyApproved.evidenceLevel, 'same_source_unverified');
      assert.equal(manuallyApproved.allowBatchSelectAll, false);

      // Verify invariant holds after process restart reload
      const reloaded = new DeliveryStagingManager({ stagingDir });
      const persisted = reloaded.getItem('ev-same-src');
      assert.equal(persisted?.status, 'approved');
      assert.equal(persisted?.evidenceLevel, 'same_source_unverified');
      assert.equal(persisted?.allowBatchSelectAll, false);
      assert.equal(persisted?.approvalAnchor?.explicitOverrideUnverified, true);
    });
  });

  it('freezes attachments immutably for preview=dispatch parity and blocks dirty attachments leaking another company or disallowed/formula/hidden content', async () => {
    await withTempDir('m3-clean-freeze', async (tmpDir) => {
      const smtpServer = new LoopbackTestSmtpServer();
      const smtpAddr = await smtpServer.start();
      try {
        const stagingDir = path.join(tmpDir, 'staging');
        const workDir = path.join(tmpDir, 'work');
        fs.mkdirSync(workDir, { recursive: true });

        const opLog = new DurableOperationLog({ logDir: path.join(tmpDir, 'oplog') });
        const manager = new DeliveryStagingManager({
          stagingDir,
          operationLog: opLog,
          attachmentAuditor: auditCleanWorkbook,
          templateMapping: DEFAULT_VISIT_TEMPLATE_V1,
          smtpAdapter: createLoopbackSmtpDispatchAdapter({ port: smtpAddr.smtpPort }),
          smtpVerifier: createLoopbackSmtpVerificationClient(smtpAddr.httpBaseUrl),
        });

        const rows = makeSampleRows();

        // 1. Clean single-company workbook for COMP-A
        const cleanSourcePath = path.join(workDir, 'comp-a-clean.xlsx');
        const cleanGen = generateCleanSingleCompanyWorkbook(cleanSourcePath, {
          companyId: 'COMP-A',
          allowedCanonicalColumns: CLEAN_ALLOWED_FIELDS,
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
          rows,
        });
        assert.equal(cleanGen.audit.clean, true);
        const originalCleanBytes = fs.readFileSync(cleanSourcePath);

        const cleanEmail = manager.stageEmailItem({
          itemId: 'mail-clean-a',
          batchId: 'batch-clean',
          companyId: 'COMP-A',
          visitId: 'V17',
          evidenceLevel: 'independently_verified',
          envelopeFrom: 'ops@batonpass.local',
          envelopeTo: ['alice@comp-a.example.test'],
          subject: '星辰精密拜访确认函',
          bodyText: '请查收贵司拜访确认函。',
          attachments: [
            {
              filename: '星辰精密_拜访确认函.xlsx',
              contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              sourcePath: cleanSourcePath,
              companyId: 'COMP-A',
              allowedFields: CLEAN_ALLOWED_FIELDS,
              pageToObjectMap: cleanGen.pageToObjectMap,
            },
          ],
        });

        const frozenAtt = cleanEmail.email!.attachments[0]!;
        assert.notEqual(frozenAtt.frozenPath, cleanSourcePath);
        assert.equal(frozenAtt.sha256, cleanGen.fileSha256);
        assert.equal(frozenAtt.byteLength, originalCleanBytes.length);
        assert.equal(fs.lstatSync(frozenAtt.frozenPath).mode & 0o777, 0o600);

        // Mutate & then DELETE original source file AFTER staging: frozen copy must remain unaffected!
        fs.writeFileSync(cleanSourcePath, Buffer.from('CORRUPTED_AFTER_STAGE'));
        fs.unlinkSync(cleanSourcePath);

        const preview = manager.previewItem(cleanEmail.itemId);
        assert.equal(preview.emailPreview?.attachments[0]?.sha256, cleanGen.fileSha256);
        assert.equal(preview.emailPreview?.attachments[0]?.audit?.clean, true);

        manager.approveItem(cleanEmail.itemId, { scopeSummary: '核对星辰精密干净附件' });
        const disp = await manager.dispatchItem(cleanEmail.itemId);
        assert.equal(disp.status, 'submitted'); // SMTP 250 only stops at `submitted`!
        assert.equal(manager.getItem(cleanEmail.itemId)?.status, 'submitted');

        const ver = await manager.verifyDeliveryItem(cleanEmail.itemId);
        assert.equal(ver.verified, true);
        assert.equal(ver.status, 'verified');

        // 2. Dirty attachment (a): leaks COMP-B row into COMP-A's attachment
        const leakedRowPath = path.join(workDir, 'dirty-leaked-row.xlsx');
        writeTemplateWorkbook(leakedRowPath, {
          headers: CLEAN_ALLOWED_FIELDS,
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
          rows: [
            {
              visitId: 'V17',
              companyId: 'COMP-A',
              companyName: '星辰精密制造',
              arrivalTime: '09:30',
              walkingSegment: '楼后 3 分钟',
              address: 'B座',
              notes: '带访客证',
            },
            {
              visitId: 'V18',
              companyId: 'COMP-B',
              companyName: '海岳工业材料',
              arrivalTime: '14:00',
              walkingSegment: '正门 5 分钟',
              address: 'A座',
              notes: '他家机密备注',
            },
          ],
        });

        const dirtyRowItem = manager.stageEmailItem({
          itemId: 'mail-dirty-row',
          batchId: 'batch-dirty',
          companyId: 'COMP-A',
          visitId: 'V17',
          evidenceLevel: 'independently_verified',
          envelopeFrom: 'ops@batonpass.local',
          envelopeTo: ['alice@comp-a.example.test'],
          subject: '脏附件测试（夹带他家行）',
          bodyText: '不应被发出',
          attachments: [
            {
              filename: 'dirty-leaked-row.xlsx',
              contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              sourcePath: leakedRowPath,
              companyId: 'COMP-A',
              allowedFields: CLEAN_ALLOWED_FIELDS,
            },
          ],
        });

        const dirtyRowPreview = manager.previewItem(dirtyRowItem.itemId);
        assert.equal(dirtyRowPreview.emailPreview?.attachments[0]?.audit?.clean, false);
        assert.ok(dirtyRowPreview.emailPreview?.attachments[0]?.audit?.reasons.includes('leaked_company_row'));

        manager.approveItem(dirtyRowItem.itemId, { scopeSummary: '验证发送前洁净守门阻断' });
        await assert.rejects(
          () => manager.dispatchItem(dirtyRowItem.itemId),
          (err: unknown) =>
            err instanceof DeliveryStagingError &&
            err.code === 'ATTACHMENT_NOT_CLEAN' &&
            Array.isArray(err.details?.reasons) &&
            (err.details?.reasons as string[]).includes('leaked_company_row'),
        );
        // Zero intent recorded and zero mail delivered for blocked dirty item!
        assert.equal(opLog.listIntents().length, 1); // Only mail-clean-a
        assert.equal(smtpServer.getInbox('alice@comp-a.example.test').length, 1);

        // 3. Dirty attachment (b): leaks disallowed `quoteAmount` column
        const leakedColPath = path.join(workDir, 'dirty-leaked-quote.xlsx');
        writeTemplateWorkbook(leakedColPath, {
          headers: [...CLEAN_ALLOWED_FIELDS, 'quoteAmount'],
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
          rows: [
            {
              visitId: 'V17',
              companyId: 'COMP-A',
              companyName: '星辰精密制造',
              arrivalTime: '09:30',
              walkingSegment: '楼后 3 分钟',
              address: 'B座',
              notes: '带访客证',
              quoteAmount: '128000',
            },
          ],
        });

        const dirtyColItem = manager.stageEmailItem({
          itemId: 'mail-dirty-col',
          batchId: 'batch-dirty',
          companyId: 'COMP-A',
          visitId: 'V17',
          evidenceLevel: 'independently_verified',
          envelopeFrom: 'ops@batonpass.local',
          envelopeTo: ['alice@comp-a.example.test'],
          subject: '脏附件测试（夹带报价列）',
          bodyText: '不应被发出',
          attachments: [
            {
              filename: 'dirty-leaked-quote.xlsx',
              contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              sourcePath: leakedColPath,
              companyId: 'COMP-A',
              allowedFields: CLEAN_ALLOWED_FIELDS,
            },
          ],
        });
        manager.previewItem(dirtyColItem.itemId);
        manager.approveItem(dirtyColItem.itemId, { scopeSummary: '验证夹带字段守门' });
        await assert.rejects(
          () => manager.dispatchItem(dirtyColItem.itemId),
          (err: unknown) =>
            err instanceof DeliveryStagingError &&
            err.code === 'ATTACHMENT_NOT_CLEAN' &&
            Array.isArray(err.details?.reasons) &&
            (err.details?.reasons as string[]).includes('disallowed_column'),
        );
        assert.equal(smtpServer.getInbox('alice@comp-a.example.test').length, 1);

        // 4. Tampering with a frozen attachment directly on disk fails closed on BOTH preview & dispatch
        const tamperItem = manager.stageEmailItem({
          itemId: 'mail-tamper',
          batchId: 'batch-dirty',
          companyId: 'COMP-A',
          visitId: 'V17',
          evidenceLevel: 'independently_verified',
          envelopeFrom: 'ops@batonpass.local',
          envelopeTo: ['alice@comp-a.example.test'],
          subject: '冻结篡改测试',
          bodyText: 'test',
          attachments: [
            {
              filename: 'clean-copy.xlsx',
              contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              content: originalCleanBytes,
              companyId: 'COMP-A',
              allowedFields: CLEAN_ALLOWED_FIELDS,
            },
          ],
        });
        manager.previewItem(tamperItem.itemId);
        manager.approveItem(tamperItem.itemId, { scopeSummary: 'approve before tamper' });
        fs.writeFileSync(tamperItem.email!.attachments[0]!.frozenPath, Buffer.from('TAMPERED'));

        assert.throws(
          () => manager.previewItem(tamperItem.itemId),
          (err: unknown) =>
            err instanceof DeliveryStagingError && err.code === 'FROZEN_ATTACHMENT_TAMPERED',
        );
        await assert.rejects(
          () => manager.dispatchItem(tamperItem.itemId),
          (err: unknown) =>
            err instanceof DeliveryStagingError && err.code === 'FROZEN_ATTACHMENT_TAMPERED',
        );

        // 5. Cross-company attachment metadata mismatch blocked at staging
        assert.throws(
          () =>
            manager.stageEmailItem({
              batchId: 'batch-dirty',
              companyId: 'COMP-A',
              visitId: 'V17',
              evidenceLevel: 'independently_verified',
              envelopeFrom: 'ops@batonpass.local',
              envelopeTo: ['alice@comp-a.example.test'],
              subject: '错配公司附件',
              bodyText: 'blocked',
              attachments: [
                {
                  filename: 'comp-b.xlsx',
                  contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                  content: originalCleanBytes,
                  companyId: 'COMP-B',
                  allowedFields: CLEAN_ALLOWED_FIELDS,
                },
              ],
            }),
          (err: unknown) => err instanceof DeliveryStagingError && err.code === 'ATTACHMENT_NOT_CLEAN',
        );
      } finally {
        await smtpServer.close();
      }
    });
  });

  it('automatically invalidates approvals when attachment, recipients, body, ERP fields, or shared dependencies change while keeping completed items untouched and never resent', async () => {
    await withTempDir('m3-invalidate', async (tmpDir) => {
      const smtpServer = new LoopbackTestSmtpServer();
      const smtpAddr = await smtpServer.start();
      const erpServer = new LoopbackDemoErpServer();
      const erpAddr = await erpServer.start();
      try {
        const stagingDir = path.join(tmpDir, 'staging');
        const manager = new DeliveryStagingManager({
          stagingDir,
          attachmentAuditor: auditCleanWorkbook,
          templateMapping: DEFAULT_VISIT_TEMPLATE_V1,
          smtpAdapter: createLoopbackSmtpDispatchAdapter({ port: smtpAddr.smtpPort }),
          smtpVerifier: createLoopbackSmtpVerificationClient(smtpAddr.httpBaseUrl),
          erpAdapter: createLoopbackErpDispatchAdapter(),
          erpVerifier: createLoopbackErpVerificationClient(erpAddr.baseUrl),
        });

        const attA = buildTemplateWorkbookBuffer({
          headers: CLEAN_ALLOWED_FIELDS,
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
          rows: [
            {
              visitId: 'V17',
              companyId: 'COMP-A',
              companyName: '星辰精密制造',
              arrivalTime: '09:30',
              walkingSegment: '楼后 3 分钟',
              address: 'B座',
              notes: 'v1',
            },
          ],
        });
        const attBV1 = buildTemplateWorkbookBuffer({
          headers: CLEAN_ALLOWED_FIELDS,
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
          rows: [
            {
              visitId: 'V18',
              companyId: 'COMP-B',
              companyName: '海岳工业材料',
              arrivalTime: '14:00',
              walkingSegment: '正门 5 分钟',
              address: 'A座',
              notes: 'v1',
            },
          ],
        });
        const attBV2 = buildTemplateWorkbookBuffer({
          headers: CLEAN_ALLOWED_FIELDS,
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
          rows: [
            {
              visitId: 'V18',
              companyId: 'COMP-B',
              companyName: '海岳工业材料',
              arrivalTime: '14:30',
              walkingSegment: '正门 5 分钟',
              address: 'A座',
              notes: 'v2 updated',
            },
          ],
        });

        const sharedDeps = { routeWorkbook: 'sha_route_v1', quoteSheet: 'sha_quote_v1' };

        const emailA = manager.stageEmailItem({
          itemId: 'inv-email-a',
          batchId: 'batch-inv',
          companyId: 'COMP-A',
          visitId: 'V17',
          evidenceLevel: 'independently_verified',
          envelopeFrom: 'ops@batonpass.local',
          envelopeTo: ['alice@comp-a.example.test'],
          subject: '公司 A 确认函',
          bodyText: '附件为公司 A 确认函',
          attachments: [
            {
              filename: 'comp-a.xlsx',
              contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              content: attA,
              companyId: 'COMP-A',
              allowedFields: CLEAN_ALLOWED_FIELDS,
            },
          ],
          sharedDependencyDigests: sharedDeps,
        });

        const emailB = manager.stageEmailItem({
          itemId: 'inv-email-b',
          batchId: 'batch-inv',
          companyId: 'COMP-B',
          visitId: 'V18',
          evidenceLevel: 'independently_verified',
          envelopeFrom: 'ops@batonpass.local',
          envelopeTo: ['bob@comp-b.example.test'],
          subject: '公司 B 确认函',
          bodyText: '附件为公司 B 确认函 v1',
          attachments: [
            {
              filename: 'comp-b.xlsx',
              contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              content: attBV1,
              companyId: 'COMP-B',
              allowedFields: CLEAN_ALLOWED_FIELDS,
            },
          ],
          sharedDependencyDigests: sharedDeps,
        });

        const erpB = manager.stageErpItem({
          itemId: 'inv-erp-b',
          batchId: 'batch-inv',
          companyId: 'COMP-B',
          visitId: 'V18',
          evidenceLevel: 'independently_verified',
          environment: 'demo',
          endpointUrl: `${erpAddr.baseUrl}/api/visits`,
          businessId: 'V18',
          fieldsToWrite: { arrivalTime: '14:00', walkingSegment: '正门 5 分钟' },
          sharedDependencyDigests: sharedDeps,
        });

        // Preview, approve, dispatch & verify Email A FIRST so it is completed!
        manager.previewItem(emailA.itemId);
        manager.approveItem(emailA.itemId, { scopeSummary: '批准公司 A' });
        await manager.dispatchItem(emailA.itemId);
        const verA = await manager.verifyDeliveryItem(emailA.itemId);
        assert.equal(verA.verified, true);

        // Preview & approve Email B and ERP B
        manager.previewItem(emailB.itemId);
        manager.approveItem(emailB.itemId, { scopeSummary: '批准公司 B v1' });
        manager.previewItem(erpB.itemId);
        manager.approveItem(erpB.itemId, { scopeSummary: '批准 ERP B v1' });

        // 1. Replace attachment on Email B -> invalidates approval back to `staged`
        const attUpdate = manager.updateEmailItem(emailB.itemId, {
          attachments: [
            {
              filename: 'comp-b.xlsx',
              contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              content: attBV2,
              companyId: 'COMP-B',
              allowedFields: CLEAN_ALLOWED_FIELDS,
            },
          ],
        });
        assert.equal(attUpdate.invalidatedApproval, true);
        assert.equal(attUpdate.item.status, 'staged');
        assert.equal(attUpdate.item.approvalAnchor, undefined);
        assert.notEqual(attUpdate.item.payloadSha256, emailB.payloadSha256);

        // Dispatch MUST refuse invalidated item until re-previewed and re-approved
        await assert.rejects(
          () => manager.dispatchItem(emailB.itemId),
          (err: unknown) => err instanceof DeliveryStagingError && err.code === 'INVALID_TRANSITION',
        );

        // 2. Re-preview & re-approve, then change recipient -> invalidates again
        manager.previewItem(emailB.itemId);
        manager.approveItem(emailB.itemId, { scopeSummary: '批准公司 B v2' });
        const rcptUpdate = manager.updateEmailItem(emailB.itemId, {
          envelopeTo: ['bob2@comp-b.example.test'],
          cc: ['lead@comp-b.example.test'],
        });
        assert.equal(rcptUpdate.invalidatedApproval, true);
        assert.equal(rcptUpdate.item.status, 'staged');
        assert.equal(rcptUpdate.item.approvalAnchor, undefined);

        // 3. Re-preview & re-approve, then change bodyText -> invalidates again
        manager.previewItem(emailB.itemId);
        manager.approveItem(emailB.itemId, { scopeSummary: '批准公司 B v3' });
        const bodyUpdate = manager.updateEmailItem(emailB.itemId, {
          bodyText: '附件为公司 B 确认函 v2（已更新到达时间）',
        });
        assert.equal(bodyUpdate.invalidatedApproval, true);
        assert.equal(bodyUpdate.item.status, 'staged');

        // 4. Change ERP fields on ERP B -> invalidates approval
        const erpUpdate = manager.updateErpItem(erpB.itemId, {
          fieldsToWrite: { arrivalTime: '14:30', walkingSegment: '正门 5 分钟' },
        });
        assert.equal(erpUpdate.invalidatedApproval, true);
        assert.equal(erpUpdate.item.status, 'staged');
        assert.equal(erpUpdate.item.approvalAnchor, undefined);

        // 5. Re-preview & re-approve Email B and ERP B, then change a SHARED DEPENDENCY!
        manager.previewItem(emailB.itemId);
        manager.approveItem(emailB.itemId, { scopeSummary: '批准公司 B 最终版' });
        manager.previewItem(erpB.itemId);
        manager.approveItem(erpB.itemId, { scopeSummary: '批准 ERP B 最终版' });

        const depReport = manager.updateSharedDependency('routeWorkbook', 'sha_route_v2');
        assert.deepEqual(depReport.invalidatedItemIds.sort(), ['inv-email-b', 'inv-erp-b']);
        assert.deepEqual(depReport.untouchedCompletedItemIds, ['inv-email-a']);

        assert.equal(manager.getItem('inv-email-b')?.status, 'staged');
        assert.equal(manager.getItem('inv-email-b')?.approvalAnchor, undefined);
        assert.equal(manager.getItem('inv-erp-b')?.status, 'staged');
        assert.equal(manager.getItem('inv-erp-b')?.approvalAnchor, undefined);
        // Completed Email A stays `verified` with original anchor & digest completely intact!
        assert.equal(manager.getItem('inv-email-a')?.status, 'verified');
        assert.ok(manager.getItem('inv-email-a')?.approvalAnchor);
        assert.equal(manager.getItem('inv-email-a')?.sharedDependencyDigests?.routeWorkbook, 'sha_route_v1');

        // Completed item is strictly immutable
        assert.throws(
          () => manager.updateEmailItem(emailA.itemId, { subject: '篡改已发邮件' }),
          (err: unknown) =>
            err instanceof DeliveryStagingError && err.code === 'ITEM_IMMUTABLE_AFTER_DISPATCH',
        );

        // Re-preview & re-approve Email B ONLY, then dispatch batch -> Email A MUST NOT resend!
        manager.previewItem(emailB.itemId);
        manager.approveItem(emailB.itemId, { scopeSummary: '共享依赖变更后重审批准公司 B' });
        const batchDispatch = await manager.dispatchApprovedInBatch('batch-inv');
        assert.deepEqual(
          batchDispatch.dispatched.map((d) => d.item.itemId),
          ['inv-email-b'],
        );
        assert.equal(batchDispatch.errors.length, 0);
        // Company A STILL has strictly 1 email — ZERO resends!
        assert.equal(smtpServer.getInbox('alice@comp-a.example.test').length, 1);
        assert.equal(smtpServer.getInbox('bob2@comp-b.example.test').length, 1);
        assert.equal(smtpServer.getInbox('lead@comp-b.example.test').length, 1);
      } finally {
        await smtpServer.close();
        await erpServer.close();
      }
    });
  });

  it('blocks dispatch when DurableOperationLog write fails and prevents double-click, replay, and crash-restart resends', async () => {
    await withTempDir('m3-antiresend', async (tmpDir) => {
      const erpServer = new LoopbackDemoErpServer();
      const erpAddr = await erpServer.start();
      try {
        // Part A: Operation log write failure MUST abort BEFORE any external adapter call!
        let faultActive = true;
        const logDir = path.join(tmpDir, 'oplog-fault');
        const faultyOpLog = new DurableOperationLog({
          logDir,
          faultHooks: {
            beforeRename: () => {
              if (faultActive) {
                throw new Error('simulated disk EIO during recordIntent');
              }
            },
          },
        });

        let adapterCalls = 0;
        const countingErpAdapter: ErpDispatchAdapter = {
          async writeVisit(req) {
            adapterCalls += 1;
            await new Promise((r) => setTimeout(r, 40));
            return createLoopbackErpDispatchAdapter().writeVisit(req);
          },
        };

        const stagingDirA = path.join(tmpDir, 'staging-a');
        const mgrA = new DeliveryStagingManager({
          stagingDir: stagingDirA,
          operationLog: faultyOpLog,
          erpAdapter: countingErpAdapter,
          erpVerifier: createLoopbackErpVerificationClient(erpAddr.baseUrl),
        });

        const item1 = mgrA.stageErpItem({
          itemId: 'erp-guard-1',
          batchId: 'batch-guard',
          companyId: 'COMP-A',
          visitId: 'V17',
          evidenceLevel: 'independently_verified',
          environment: 'demo',
          endpointUrl: `${erpAddr.baseUrl}/api/visits`,
          businessId: 'V17-GUARD',
          idempotencyKey: 'idem-v17-guard',
          fieldsToWrite: { arrivalTime: '09:30' },
        });
        mgrA.previewItem(item1.itemId);
        mgrA.approveItem(item1.itemId, { scopeSummary: 'guardrail test' });

        await assert.rejects(
          () => mgrA.dispatchItem(item1.itemId),
          (err: unknown) => err instanceof DeliveryStagingError && err.code === 'INTENT_PERSIST_FAILED',
        );
        assert.equal(adapterCalls, 0);
        assert.equal(erpServer.getStats().totalWriteAttempts, 0);
        assert.equal(mgrA.getItem(item1.itemId)?.status, 'approved');

        // Part B: Double-click concurrency gate -> ONLY ONE send permit granted!
        faultActive = false;
        const [r1, r2] = await Promise.allSettled([
          mgrA.dispatchItem(item1.itemId),
          mgrA.dispatchItem(item1.itemId),
        ]);
        const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
        const rejected = [r1, r2].filter((r) => r.status === 'rejected');
        assert.equal(fulfilled.length, 1);
        assert.equal(rejected.length, 1);
        assert.equal(
          (rejected[0] as PromiseRejectedResult).reason instanceof DeliveryStagingError &&
            ((rejected[0] as PromiseRejectedResult).reason as DeliveryStagingError).code,
          'DUPLICATE_DISPATCH_BLOCKED',
        );
        assert.equal(adapterCalls, 1);
        assert.equal(erpServer.getStats().totalWriteAttempts, 1);

        // Part C: Sequential replay + process restart replay MUST be blocked!
        await assert.rejects(
          () => mgrA.dispatchItem(item1.itemId),
          (err: unknown) =>
            err instanceof DeliveryStagingError && err.code === 'DUPLICATE_DISPATCH_BLOCKED',
        );

        const restartedMgrA = new DeliveryStagingManager({
          stagingDir: stagingDirA,
          operationLog: new DurableOperationLog({ logDir }),
          erpAdapter: countingErpAdapter,
          erpVerifier: createLoopbackErpVerificationClient(erpAddr.baseUrl),
        });
        await assert.rejects(
          () => restartedMgrA.dispatchItem(item1.itemId),
          (err: unknown) =>
            err instanceof DeliveryStagingError && err.code === 'DUPLICATE_DISPATCH_BLOCKED',
        );
        // Reusing same ERP businessId+idempotencyKey on a new item is ALSO blocked
        assert.throws(
          () =>
            restartedMgrA.stageErpItem({
              itemId: 'erp-guard-replay',
              batchId: 'batch-guard',
              companyId: 'COMP-A',
              visitId: 'V17',
              evidenceLevel: 'independently_verified',
              environment: 'demo',
              endpointUrl: `${erpAddr.baseUrl}/api/visits`,
              businessId: 'V17-GUARD',
              idempotencyKey: 'idem-v17-guard',
              fieldsToWrite: { arrivalTime: '09:30' },
            }),
          (err: unknown) =>
            err instanceof DeliveryStagingError && err.code === 'DUPLICATE_DISPATCH_BLOCKED',
        );
        assert.equal(adapterCalls, 1);
        assert.equal(erpServer.getStats().totalWriteAttempts, 1);

        // Part D: Crash right AFTER `operationLog.recordIntent` BEFORE `state.json` flips to `intent_saved`
        const stagingDirCrash = path.join(tmpDir, 'staging-crash');
        const opLogCrashDir = path.join(tmpDir, 'oplog-crash');
        const opLogCrash = new DurableOperationLog({ logDir: opLogCrashDir });
        let crashAdapterCalls = 0;
        const crashAdapter: ErpDispatchAdapter = {
          async writeVisit(req) {
            crashAdapterCalls += 1;
            return createLoopbackErpDispatchAdapter().writeVisit(req);
          },
        };

        const mgrBeforeCrash = new DeliveryStagingManager({
          stagingDir: stagingDirCrash,
          operationLog: opLogCrash,
          erpAdapter: crashAdapter,
          erpVerifier: createLoopbackErpVerificationClient(erpAddr.baseUrl),
        });
        const crashItem = mgrBeforeCrash.stageErpItem({
          itemId: 'erp-crash-win',
          batchId: 'batch-crash',
          companyId: 'COMP-B',
          visitId: 'V18',
          evidenceLevel: 'independently_verified',
          environment: 'demo',
          endpointUrl: `${erpAddr.baseUrl}/api/visits`,
          businessId: 'V18-CRASH',
          fieldsToWrite: { arrivalTime: '14:00' },
        });
        mgrBeforeCrash.previewItem(crashItem.itemId);
        const approvedCrashItem = mgrBeforeCrash.approveItem(crashItem.itemId, {
          scopeSummary: 'crash window test',
        });

        // Simulate crash: intent persisted in DurableOperationLog, state.json still says `approved`
        const deterministicTxId = `deliv_tx_${approvedCrashItem.itemId}_${approvedCrashItem.payloadSha256.slice(0, 16)}`;
        opLogCrash.recordIntent({
          txId: deterministicTxId,
          kind: 'delivery_dispatch',
          payloadDigest: approvedCrashItem.payloadSha256,
          targetRef: `delivery:erp:V18-CRASH:${approvedCrashItem.itemId}`,
          viewsToBackfill: ['delivery_manifest'],
          externalRef: `erp:V18-CRASH:${approvedCrashItem.erp!.idempotencyKey}`,
        });

        // Restart process: trying to dispatch MUST detect prior intent, mark `unknown`, and NEVER send!
        const mgrAfterCrash = new DeliveryStagingManager({
          stagingDir: stagingDirCrash,
          operationLog: new DurableOperationLog({ logDir: opLogCrashDir }),
          erpAdapter: crashAdapter,
          erpVerifier: createLoopbackErpVerificationClient(erpAddr.baseUrl),
        });
        await assert.rejects(
          () => mgrAfterCrash.dispatchItem(crashItem.itemId),
          (err: unknown) =>
            err instanceof DeliveryStagingError && err.code === 'DUPLICATE_DISPATCH_BLOCKED',
        );
        assert.equal(crashAdapterCalls, 0);
        assert.equal(mgrAfterCrash.getItem(crashItem.itemId)?.status, 'unknown');

        // Independent verification sees 404 on ERP -> cleanly transitions `unknown -> failed` (no effect proven), ZERO resends!
        const verCrash = await mgrAfterCrash.verifyDeliveryItem(crashItem.itemId);
        assert.equal(verCrash.verified, false);
        assert.equal(verCrash.status, 'failed');
        assert.equal(crashAdapterCalls, 0);

        // Also test explicit `reconcileInterruptedDispatches()` on restart
        const recReport = mgrAfterCrash.reconcileInterruptedDispatches();
        assert.ok(recReport.alreadySettled.includes(crashItem.itemId));
      } finally {
        await erpServer.close();
      }
    });
  });

  it('runs full M3 end-to-end trial: 2 isolated emails + 2 ERP writes with 2nd `commit_then_timeout` -> `unknown` -> independent verification -> `verified` with ZERO resends, plus reply-to-original mapping & ambiguity handling', async () => {
    await withTempDir('m3-e2e-full', async (tmpDir) => {
      const smtpServer = new LoopbackTestSmtpServer();
      const smtpAddr = await smtpServer.start();
      const erpServer = new LoopbackDemoErpServer();
      const erpAddr = await erpServer.start();

      try {
        const workDir = path.join(tmpDir, 'work');
        fs.mkdirSync(workDir, { recursive: true });
        const stagingDir = path.join(tmpDir, 'staging');
        const opLog = new DurableOperationLog({ logDir: path.join(tmpDir, 'oplog') });

        let smtpSendCalls = 0;
        const baseSmtpAdapter = createLoopbackSmtpDispatchAdapter({ port: smtpAddr.smtpPort });
        const countedSmtpAdapter: SmtpDispatchAdapter = {
          async sendMail(req) {
            smtpSendCalls += 1;
            return baseSmtpAdapter.sendMail(req);
          },
        };

        let erpWriteCalls = 0;
        const baseErpAdapter = createLoopbackErpDispatchAdapter(1_500);
        const countedErpAdapter: ErpDispatchAdapter = {
          async writeVisit(req) {
            erpWriteCalls += 1;
            return baseErpAdapter.writeVisit(req);
          },
        };

        const manager = new DeliveryStagingManager({
          stagingDir,
          endpoints: {
            smtpEndpoint: `smtp://127.0.0.1:${smtpAddr.smtpPort}`,
            erpEndpoint: erpAddr.baseUrl,
          },
          operationLog: opLog,
          attachmentAuditor: auditCleanWorkbook,
          templateMapping: DEFAULT_VISIT_TEMPLATE_V1,
          smtpAdapter: countedSmtpAdapter,
          smtpVerifier: createLoopbackSmtpVerificationClient(smtpAddr.httpBaseUrl),
          erpAdapter: countedErpAdapter,
          erpVerifier: createLoopbackErpVerificationClient(erpAddr.baseUrl),
        });

        const rows = makeSampleRows();
        const attPathA = path.join(workDir, '星辰精密_V17.xlsx');
        const attPathB = path.join(workDir, '海岳材料_V18.xlsx');

        const genA = generateCleanSingleCompanyWorkbook(attPathA, {
          companyId: 'COMP-A',
          allowedCanonicalColumns: CLEAN_ALLOWED_FIELDS,
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
          rows,
        });
        const genB = generateCleanSingleCompanyWorkbook(attPathB, {
          companyId: 'COMP-B',
          allowedCanonicalColumns: CLEAN_ALLOWED_FIELDS,
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
          rows,
        });
        assert.equal(genA.audit.clean, true);
        assert.equal(genB.audit.clean, true);

        // Stage 4 controlled exit items (2 emails + 2 ERP visits)
        // Original sent packet for Company A puts COMP-A visit V17 on original page 2 (page 1 = cover).
        const emailA = manager.stageEmailItem({
          itemId: 'trial-email-a',
          batchId: 'trial-batch-1',
          companyId: 'COMP-A',
          visitId: 'V17',
          evidenceLevel: 'independently_verified',
          envelopeFrom: 'coordinator@batonpass.local',
          envelopeTo: ['contact-a@alpha.example.test'],
          subject: '星辰精密 · 明日拜访确认函（09:30 楼后访客入口）',
          bodyText: '您好，第 1 页为日程总览，第 2 页为贵司拜访确认函，请查收。',
          messageId: '<trial-msg-alpha-001@batonpass.local>',
          attachments: [
            {
              filename: '星辰精密_拜访确认函.xlsx',
              contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              sourcePath: attPathA,
              companyId: 'COMP-A',
              allowedFields: CLEAN_ALLOWED_FIELDS,
              pageToObjectMap: {
                '1': { visitId: 'V17-cover', companyId: 'COMP-A' },
                '2': { visitId: 'V17', companyId: 'COMP-A' },
              },
            },
          ],
        });

        const emailB = manager.stageEmailItem({
          itemId: 'trial-email-b',
          batchId: 'trial-batch-1',
          companyId: 'COMP-B',
          visitId: 'V18',
          evidenceLevel: 'independently_verified',
          envelopeFrom: 'coordinator@batonpass.local',
          envelopeTo: ['contact-b@beta.example.test'],
          subject: '海岳材料 · 明日拜访确认函（14:00 正门）',
          bodyText: '您好，附件为贵司拜访确认函，请查收。',
          messageId: '<trial-msg-beta-002@batonpass.local>',
          attachments: [
            {
              filename: '海岳材料_拜访确认函.xlsx',
              contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              sourcePath: attPathB,
              companyId: 'COMP-B',
              allowedFields: CLEAN_ALLOWED_FIELDS,
              pageToObjectMap: genB.pageToObjectMap,
            },
          ],
        });

        const erp1 = manager.stageErpItem({
          itemId: 'trial-erp-1',
          batchId: 'trial-batch-1',
          companyId: 'COMP-A',
          visitId: 'V17',
          evidenceLevel: 'independently_verified',
          environment: 'demo-local',
          endpointUrl: `${erpAddr.baseUrl}/api/visits`,
          businessId: 'V17',
          idempotencyKey: 'idem-trial-v17',
          fieldsToWrite: {
            companyName: '星辰精密制造',
            arrivalTime: '09:30',
            walkingSegment: '楼后访客入口步行 3 分钟',
            notes: '带访客证',
          },
        });

        const erp2 = manager.stageErpItem({
          itemId: 'trial-erp-2',
          batchId: 'trial-batch-1',
          companyId: 'COMP-B',
          visitId: 'V18',
          evidenceLevel: 'independently_verified',
          environment: 'demo-local',
          endpointUrl: `${erpAddr.baseUrl}/api/visits`,
          businessId: 'V18',
          idempotencyKey: 'idem-trial-v18',
          fieldsToWrite: {
            companyName: '海岳工业材料',
            arrivalTime: '14:00',
            walkingSegment: '正门步行 5 分钟',
            notes: '前台换证',
          },
        });

        // Preview all 4, then batch-approve all 4 (all independently_verified)
        for (const id of [emailA.itemId, emailB.itemId, erp1.itemId, erp2.itemId]) {
          manager.previewItem(id);
        }
        const batchApproved = manager.approveBatchSelectedAll('trial-batch-1', {
          scopeSummary: '首验 4 项受控交付全量确认',
          grantGeneration: 1,
        });
        assert.equal(batchApproved.approvedItemIds.length, 4);
        assert.equal(batchApproved.skipped.length, 0);

        // Inject Codex §6.1 fault on ERP #2 (`V18`): server commits record, then drops socket!
        erpServer.setFaultRule({
          businessId: 'V18',
          mode: 'commit_then_timeout',
          once: true,
        });

        // Dispatch all 4
        const resEmailA = await manager.dispatchItem(emailA.itemId);
        const resEmailB = await manager.dispatchItem(emailB.itemId);
        const resErp1 = await manager.dispatchItem(erp1.itemId);
        const resErp2 = await manager.dispatchItem(erp2.itemId);

        assert.equal(resEmailA.status, 'submitted');
        assert.equal(resEmailB.status, 'submitted');
        assert.equal(resErp1.status, 'submitted');
        // ERP #2 MUST become `unknown` ("已发出，结果未知"), NEVER `submitted`/`verified`, NEVER auto-retried!
        assert.equal(resErp2.status, 'unknown');
        assert.ok(resErp2.statusSummary.includes('结果未知'));
        assert.equal(manager.getItem(erp2.itemId)?.status, 'unknown');
        assert.equal(erpWriteCalls, 2);
        assert.equal(erpServer.getStats().totalWriteAttempts, 2);
        assert.equal(erpServer.getStats().committedCount, 2);

        // Attempting to re-dispatch `unknown` ERP #2 MUST fail closed!
        await assert.rejects(
          () => manager.dispatchItem(erp2.itemId),
          (err: unknown) =>
            err instanceof DeliveryStagingError && err.code === 'DUPLICATE_DISPATCH_BLOCKED',
        );
        assert.equal(erpWriteCalls, 2);

        // Independent end-to-end verification from the OTHER side (pure read-only GET!)
        const verEmailA = await manager.verifyDeliveryItem(emailA.itemId);
        const verEmailB = await manager.verifyDeliveryItem(emailB.itemId);
        const verErp1 = await manager.verifyDeliveryItem(erp1.itemId);
        const verErp2 = await manager.verifyDeliveryItem(erp2.itemId);

        assert.equal(verEmailA.verified, true);
        assert.equal(verEmailA.status, 'verified');
        assert.equal(verEmailB.verified, true);
        assert.equal(verEmailB.status, 'verified');
        assert.equal(verErp1.verified, true);
        assert.equal(verErp1.status, 'verified');
        assert.equal(verErp2.verified, true);
        assert.equal(verErp2.status, 'verified');

        // Verify strict counts on independent test servers:
        // - Exactly 1 email per isolated inbox (no cross-company leak)
        // - Exactly 2 ERP records, 2 total write attempts, ZERO resends!
        assert.equal(smtpServer.getInbox('contact-a@alpha.example.test').length, 1);
        assert.equal(smtpServer.getInbox('contact-b@beta.example.test').length, 1);
        assert.equal(
          sha256(smtpServer.getInbox('contact-a@alpha.example.test')[0]!.attachments[0]!.content),
          genA.fileSha256,
        );
        assert.equal(
          sha256(smtpServer.getInbox('contact-b@beta.example.test')[0]!.attachments[0]!.content),
          genB.fileSha256,
        );
        assert.equal(smtpSendCalls, 2);
        assert.equal(erpWriteCalls, 2);
        const statsAfterVerify = erpServer.getStats();
        assert.equal(statsAfterVerify.totalWriteAttempts, 2);
        assert.equal(statsAfterVerify.committedCount, 2);
        assert.equal(statsAfterVerify.uniqueBusinessCount, 2);
        assert.equal(statsAfterVerify.idempotentHitCount, 0);

        // Also verify `reject_before_commit` transitions cleanly to `failed` with zero commits
        erpServer.setFaultRule({
          businessId: 'V19-FAIL',
          mode: 'reject_before_commit',
          once: true,
        });
        const erpReject = manager.stageErpItem({
          itemId: 'trial-erp-reject',
          batchId: 'trial-batch-reject',
          companyId: 'COMP-C',
          visitId: 'V19',
          evidenceLevel: 'independently_verified',
          environment: 'demo-local',
          endpointUrl: `${erpAddr.baseUrl}/api/visits`,
          businessId: 'V19-FAIL',
          fieldsToWrite: { arrivalTime: '16:00' },
        });
        manager.previewItem(erpReject.itemId);
        manager.approveItem(erpReject.itemId, { scopeSummary: 'reject before commit check' });
        const rejectRes = await manager.dispatchItem(erpReject.itemId);
        assert.equal(rejectRes.status, 'failed');
        assert.equal(erpServer.getVisit('V19-FAIL'), undefined);
        assert.equal(erpServer.getStats().committedCount, 2);

        // -----------------------------------------------------------------------
        // Step ④: External recipient replies referencing ORIGINAL page 2 after
        // the internal workbook was reordered so page 2 is now COMP-B!
        // -----------------------------------------------------------------------
        const reorderedCurrentMap = {
          '1': { visitId: 'V17', companyId: 'COMP-A' },
          '2': { visitId: 'V18', companyId: 'COMP-B' }, // Reordered! Page 2 is now COMP-B!
        };

        const postReply = await postLoopbackJson(`${smtpAddr.httpBaseUrl}/replies`, {
          from: 'contact-a@alpha.example.test',
          to: 'coordinator@batonpass.local',
          subject: 'Re: 星辰精密 · 明日拜访确认函（09:30 楼后访客入口）',
          bodyText: '收到确认函，第二页的时间可以，价格先别定，见面再细谈。',
          inReplyTo: '<trial-msg-alpha-001@batonpass.local>',
          references: ['<trial-msg-alpha-001@batonpass.local>'],
        });
        assert.equal(postReply.statusCode, 201);

        const fetchedReplies = await fetchLoopbackSmtpReplies(smtpAddr.httpBaseUrl, {
          inReplyTo: '<trial-msg-alpha-001@batonpass.local>',
        });
        assert.equal(fetchedReplies.length, 1);

        const replyCandidate = manager.ingestIncomingReply({
          ...fetchedReplies[0]!,
          currentPageToObjectMap: reorderedCurrentMap,
        });

        assert.equal(replyCandidate.resolutionStatus, 'mapped_to_original');
        assert.equal(replyCandidate.matchedDeliveryItemId, emailA.itemId);
        assert.equal(replyCandidate.matchedVisitId, 'V17');
        // MUST map to COMP-A (original page 2), NEVER mis-assign to reordered page 2 (COMP-B)!
        assert.equal(replyCandidate.matchedCompanyId, 'COMP-A');
        assert.equal(replyCandidate.matchedOriginalPage, 2);
        assert.equal(replyCandidate.proposedPatch?.timeAccepted, true);
        assert.equal(replyCandidate.proposedPatch?.pricePending, true);
        assert.equal(replyCandidate.proposedPatch?.note, '这家认可时间，价格未决');
        assert.ok(replyCandidate.originalSentSummary?.includes('COMP-B'));
        // Strictly unapproved candidate; NEVER auto-sends, NEVER triggers 3rd ERP write!
        assert.equal(replyCandidate.humanApproved, false);
        assert.equal(replyCandidate.autoTriggersSend, false);
        assert.equal(replyCandidate.autoTriggersErpWrite, false);

        // Even after explicit human approval of candidate, zero sends & zero 3rd ERP write!
        const approvedCandidate = manager.approveReplyCandidate(replyCandidate.candidateId);
        assert.equal(approvedCandidate.humanApproved, true);
        assert.equal(approvedCandidate.autoTriggersSend, false);
        assert.equal(approvedCandidate.autoTriggersErpWrite, false);

        assert.equal(smtpSendCalls, 2);
        assert.equal(erpServer.getStats().committedCount, 2);
        assert.equal(erpServer.getStats().uniqueBusinessCount, 2);

        // -----------------------------------------------------------------------
        // Reply Ambiguity Guardrails: NEVER guess by page, subject, or sender!
        // -----------------------------------------------------------------------

        // (a) Lost In-Reply-To & References (even though sender, subject & page 2 look right)
        const noRefCand = manager.ingestIncomingReply({
          replyMessageId: '<reply-noref@alpha.example.test>',
          from: 'contact-a@alpha.example.test',
          subject: 'Re: 星辰精密 · 明日拜访确认函（09:30 楼后访客入口）',
          bodyText: '第二页的时间可以，价格先别定。',
          currentPageToObjectMap: reorderedCurrentMap,
        });
        assert.equal(noRefCand.resolutionStatus, 'ambiguous_needs_human_pick');
        assert.equal(noRefCand.matchedCompanyId, undefined);
        assert.ok(noRefCand.ambiguityReasons?.some((r) => r.includes('missing_references')));
        assert.equal(noRefCand.humanApproved, false);
        assert.equal(noRefCand.autoTriggersSend, false);
        assert.equal(noRefCand.autoTriggersErpWrite, false);

        // (b) Forwarded reply
        const fwdCand = manager.ingestIncomingReply({
          replyMessageId: '<reply-fwd@alpha.example.test>',
          inReplyTo: '<trial-msg-alpha-001@batonpass.local>',
          from: 'contact-a@alpha.example.test',
          subject: 'Fwd: 星辰精密 · 明日拜访确认函',
          bodyText: '转发确认，第二页时间可以。',
        });
        assert.equal(fwdCand.resolutionStatus, 'ambiguous_needs_human_pick');
        assert.ok(fwdCand.ambiguityReasons?.some((r) => r.includes('forwarded_message')));

        // (c) Multiple matching sent emails in References
        const multiCand = manager.ingestIncomingReply({
          replyMessageId: '<reply-multi@alpha.example.test>',
          references: [
            '<trial-msg-alpha-001@batonpass.local>',
            '<trial-msg-beta-002@batonpass.local>',
          ],
          from: 'contact-a@alpha.example.test',
          subject: 'Re: 汇总确认',
          bodyText: '第二页时间可以',
        });
        assert.equal(multiCand.resolutionStatus, 'ambiguous_needs_human_pick');
        assert.ok(multiCand.ambiguityReasons?.some((r) => r.includes('multiple_original_candidates')));

        // (d) Sender not in original recipients
        const wrongSenderCand = manager.ingestIncomingReply({
          replyMessageId: '<reply-stranger@other.example.test>',
          inReplyTo: '<trial-msg-alpha-001@batonpass.local>',
          from: 'stranger@other.example.test',
          subject: 'Re: 星辰精密',
          bodyText: '第二页时间可以',
        });
        assert.equal(wrongSenderCand.resolutionStatus, 'ambiguous_needs_human_pick');
        assert.ok(wrongSenderCand.ambiguityReasons?.some((r) => r.includes('sender_mismatch')));

        // (e) Missing page mapping in original sent version (asks about page 3)
        const missingPageCand = manager.ingestIncomingReply({
          replyMessageId: '<reply-page3@alpha.example.test>',
          inReplyTo: '<trial-msg-alpha-001@batonpass.local>',
          from: 'contact-a@alpha.example.test',
          subject: 'Re: 星辰精密',
          bodyText: '第 3 页的时间可以',
        });
        assert.equal(missingPageCand.resolutionStatus, 'ambiguous_needs_human_pick');
        assert.ok(missingPageCand.ambiguityReasons?.some((r) => r.includes('original_page_mapping_missing')));

        // (f) Expired original sent version -> MUST NOT substitute current version!
        manager.markOriginalVersionExpired(emailA.itemId);
        const expiredCand = manager.ingestIncomingReply({
          replyMessageId: '<reply-expired@alpha.example.test>',
          inReplyTo: '<trial-msg-alpha-001@batonpass.local>',
          from: 'contact-a@alpha.example.test',
          subject: 'Re: 星辰精密',
          bodyText: '第二页的时间可以，价格先别定',
        });
        assert.equal(expiredCand.resolutionStatus, 'ambiguous_needs_human_pick');
        assert.ok(expiredCand.ambiguityReasons?.some((r) => r.includes('original_version_expired')));

        // Cannot approve an ambiguous candidate before human disambiguation
        assert.throws(
          () => manager.approveReplyCandidate(noRefCand.candidateId),
          (err: unknown) => err instanceof DeliveryStagingError && err.code === 'INVALID_TRANSITION',
        );

        // Human explicit disambiguation keeps `humanApproved: false`, `autoTriggersSend: false`, `autoTriggersErpWrite: false`
        const picked = manager.resolveAmbiguousReplyCandidate(noRefCand.candidateId, {
          deliveryItemId: emailA.itemId,
          visitId: 'V17',
          companyId: 'COMP-A',
          originalPage: 2,
        });
        assert.equal(picked.resolutionStatus, 'mapped_to_original');
        assert.equal(picked.matchedCompanyId, 'COMP-A');
        assert.equal(picked.humanApproved, false);
        assert.equal(picked.autoTriggersSend, false);
        assert.equal(picked.autoTriggersErpWrite, false);

        // Final confirmation: reply ingestion & disambiguation caused ZERO extra sends and ZERO 3rd ERP write!
        assert.equal(smtpSendCalls, 2);
        assert.equal(erpServer.getStats().committedCount, 2);
        assert.equal(erpServer.getStats().uniqueBusinessCount, 2);

        // Canonical digest determinism sanity check
        assert.equal(
          computeDeliveryCanonicalDigest({ b: 2, a: 1 }),
          computeDeliveryCanonicalDigest({ a: 1, b: 2 }),
        );
      } finally {
        await smtpServer.close();
        await erpServer.close();
      }
    });
  });

  it('blocks hidden worksheets, comments, external links, and formula workbooks in the pre-dispatch clean attachment gate', async () => {
    await withTempDir('m3-ooxml-hazards', async (tmpDir) => {
      const smtpServer = new LoopbackTestSmtpServer();
      const smtpAddr = await smtpServer.start();
      try {
        const stagingDir = path.join(tmpDir, 'staging');
        const opLog = new DurableOperationLog({ logDir: path.join(tmpDir, 'oplog') });
        const manager = new DeliveryStagingManager({
          stagingDir,
          operationLog: opLog,
          attachmentAuditor: auditCleanWorkbook,
          templateMapping: DEFAULT_VISIT_TEMPLATE_V1,
          smtpAdapter: createLoopbackSmtpDispatchAdapter({ port: smtpAddr.smtpPort }),
          smtpVerifier: createLoopbackSmtpVerificationClient(smtpAddr.httpBaseUrl),
        });

        const baseCleanBuf = buildTemplateWorkbookBuffer({
          headers: CLEAN_ALLOWED_FIELDS,
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
          rows: [
            {
              visitId: 'V17',
              companyId: 'COMP-A',
              companyName: '星辰精密制造',
              arrivalTime: '09:30',
              walkingSegment: '楼后 3 分钟',
              address: 'B座',
              notes: '带访客证',
            },
          ],
        });

        const mutateXlsx = (mutator: (entries: Map<string, Buffer>) => void): Buffer => {
          const entries = readZipBuffer(baseCleanBuf);
          mutator(entries);
          return buildZipBuffer(
            Array.from(entries.entries()).map(([name, data]) => ({ name, data })),
          );
        };

        const hazardCases: Array<{
          id: string;
          expectedReason: string;
          buf: Buffer;
        }> = [
          {
            id: 'hazard-hidden-sheet',
            expectedReason: 'hidden_worksheet',
            buf: mutateXlsx((entries) => {
              const wb = entries.get('xl/workbook.xml')!.toString('utf8');
              entries.set(
                'xl/workbook.xml',
                Buffer.from(
                  wb.replace(
                    '</sheets>',
                    '<sheet name="HiddenQuotes" sheetId="2" state="hidden" r:id="rId2"/></sheets>',
                  ),
                  'utf8',
                ),
              );
            }),
          },
          {
            id: 'hazard-comments',
            expectedReason: 'comments_detected',
            buf: mutateXlsx((entries) => {
              entries.set(
                'xl/comments1.xml',
                Buffer.from(
                  '<?xml version="1.0" encoding="UTF-8"?><comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><commentList><comment ref="A1"><text><t>内部报价底线不可发客户</t></text></comment></commentList></comments>',
                  'utf8',
                ),
              );
            }),
          },
          {
            id: 'hazard-external-link',
            expectedReason: 'external_links_detected',
            buf: mutateXlsx((entries) => {
              entries.set(
                'xl/externalLinks/externalLink1.xml',
                Buffer.from(
                  '<?xml version="1.0" encoding="UTF-8"?><externalLink xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>',
                  'utf8',
                ),
              );
            }),
          },
          {
            id: 'hazard-formula',
            expectedReason: 'formula_detected',
            buf: mutateXlsx((entries) => {
              const sheetXml = entries.get('xl/worksheets/sheet1.xml')!.toString('utf8');
              entries.set(
                'xl/worksheets/sheet1.xml',
                Buffer.from(
                  sheetXml.replace('</row></sheetData>', '<c r="H2"><f>1+1</f><v>2</v></c></row></sheetData>'),
                  'utf8',
                ),
              );
            }),
          },
        ];

        for (const hc of hazardCases) {
          const item = manager.stageEmailItem({
            itemId: hc.id,
            batchId: 'batch-hazards',
            companyId: 'COMP-A',
            visitId: 'V17',
            evidenceLevel: 'independently_verified',
            envelopeFrom: 'ops@batonpass.local',
            envelopeTo: ['alice@comp-a.example.test'],
            subject: `Hazard test ${hc.id}`,
            bodyText: 'must be blocked',
            attachments: [
              {
                filename: `${hc.id}.xlsx`,
                contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                content: hc.buf,
                companyId: 'COMP-A',
                allowedFields: CLEAN_ALLOWED_FIELDS,
              },
            ],
          });

          const prev = manager.previewItem(item.itemId);
          assert.equal(prev.emailPreview?.attachments[0]?.audit?.clean, false);
          assert.ok(
            prev.emailPreview?.attachments[0]?.audit?.reasons.includes(hc.expectedReason as never),
            `expected ${hc.expectedReason} in ${JSON.stringify(prev.emailPreview?.attachments[0]?.audit?.reasons)}`,
          );

          manager.approveItem(item.itemId, { scopeSummary: `audit gate check ${hc.id}` });
          await assert.rejects(
            () => manager.dispatchItem(item.itemId),
            (err: unknown) =>
              err instanceof DeliveryStagingError &&
              err.code === 'ATTACHMENT_NOT_CLEAN' &&
              Array.isArray(err.details?.reasons) &&
              (err.details?.reasons as string[]).includes(hc.expectedReason),
          );
        }

        // ZERO intents persisted and ZERO emails sent across all 4 hazardous workbooks!
        assert.equal(opLog.listIntents().length, 0);
        assert.equal(smtpServer.getInbox('alice@comp-a.example.test').length, 0);
      } finally {
        await smtpServer.close();
      }
    });
  });

  it('transitions submitted -> unknown on remote verification mismatch, recovers interrupted intent_saved on restart without resending, and flags missing original attachments on reply', async () => {
    await withTempDir('m3-verify-mismatch', async (tmpDir) => {
      const stagingDir = path.join(tmpDir, 'staging');
      const opLogDir = path.join(tmpDir, 'oplog');
      const opLog = new DurableOperationLog({ logDir: opLogDir });

      const sampleCleanBuf = buildTemplateWorkbookBuffer({
        headers: CLEAN_ALLOWED_FIELDS,
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
        rows: [
          {
            visitId: 'V17',
            companyId: 'COMP-A',
            companyName: '星辰精密制造',
            arrivalTime: '09:30',
            walkingSegment: '楼后 3 分钟',
            address: 'B座',
            notes: '带访客证',
          },
        ],
      });

      let smtpCalls = 0;
      let erpCalls = 0;

      // 1. Email where independent verifier returns corrupted attachment bytes -> `submitted -> unknown`!
      const mgr = new DeliveryStagingManager({
        stagingDir,
        operationLog: opLog,
        attachmentAuditor: auditCleanWorkbook,
        templateMapping: DEFAULT_VISIT_TEMPLATE_V1,
        smtpAdapter: {
          async sendMail() {
            smtpCalls += 1;
            return { accepted: true, serverReceipt: '250 OK queued' };
          },
        },
        smtpVerifier: {
          async getInbox() {
            return [
              {
                messageId: '<mismatch-email@batonpass.local>',
                from: 'ops@batonpass.local',
                to: ['alice@comp-a.example.test'],
                subject: '附件核对不匹配测试',
                bodyText: '正文',
                attachments: [
                  {
                    index: 0,
                    filename: 'comp-a.xlsx',
                    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                    byteLength: 10,
                    sha256: sha256(Buffer.from('CORRUPT!!!')),
                  },
                ],
              },
            ];
          },
          async getAttachment() {
            return {
              content: Buffer.from('CORRUPT!!!'),
              sha256: sha256(Buffer.from('CORRUPT!!!')),
            };
          },
        },
        erpAdapter: {
          async writeVisit() {
            erpCalls += 1;
            return { accepted: true, serverReceipt: 'HTTP 201' };
          },
        },
        erpVerifier: {
          async getVisitByBusinessId(businessId) {
            if (businessId === 'V-DUP') {
              return {
                businessId: 'V-DUP',
                companyId: 'COMP-A',
                fields: { arrivalTime: '09:30' },
                commitCount: 2, // Duplicate commit must NOT verify!
              };
            }
            return {
              businessId,
              companyId: 'COMP-B',
              fields: { arrivalTime: '14:00' },
              commitCount: 1,
            };
          },
        },
      });

      const badEmail = mgr.stageEmailItem({
        itemId: 'mismatch-mail-1',
        batchId: 'batch-mm',
        companyId: 'COMP-A',
        visitId: 'V17',
        evidenceLevel: 'independently_verified',
        envelopeFrom: 'ops@batonpass.local',
        envelopeTo: ['alice@comp-a.example.test'],
        subject: '附件核对不匹配测试',
        bodyText: '正文',
        messageId: '<mismatch-email@batonpass.local>',
        attachments: [
          {
            filename: 'comp-a.xlsx',
            contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            content: sampleCleanBuf,
            companyId: 'COMP-A',
            allowedFields: CLEAN_ALLOWED_FIELDS,
            pageToObjectMap: { '2': { visitId: 'V17', companyId: 'COMP-A' } },
          },
        ],
      });
      mgr.previewItem(badEmail.itemId);
      mgr.approveItem(badEmail.itemId, { scopeSummary: 'mismatch verify test' });
      const dMail = await mgr.dispatchItem(badEmail.itemId);
      assert.equal(dMail.status, 'submitted');

      const vMail = await mgr.verifyDeliveryItem(badEmail.itemId);
      assert.equal(vMail.verified, false);
      assert.equal(vMail.status, 'unknown');
      assert.ok(vMail.mismatches.length > 0);
      assert.equal(smtpCalls, 1);

      // 2. ERP where remote lookup reports commitCount === 2 -> `submitted -> unknown`!
      const dupErp = mgr.stageErpItem({
        itemId: 'mismatch-erp-1',
        batchId: 'batch-mm',
        companyId: 'COMP-A',
        visitId: 'V17',
        evidenceLevel: 'independently_verified',
        environment: 'demo',
        endpointUrl: 'http://127.0.0.1:4390/api/visits',
        businessId: 'V-DUP',
        fieldsToWrite: { arrivalTime: '09:30' },
      });
      mgr.previewItem(dupErp.itemId);
      mgr.approveItem(dupErp.itemId, { scopeSummary: 'dup commit check' });
      await mgr.dispatchItem(dupErp.itemId);
      const vErp = await mgr.verifyDeliveryItem(dupErp.itemId);
      assert.equal(vErp.verified, false);
      assert.equal(vErp.status, 'unknown');
      assert.ok(vErp.mismatches.some((m) => m.includes('入账条数')));
      assert.equal(erpCalls, 1);

      // 3. Delete original frozen attachment -> reply MUST stop at `ambiguous_needs_human_pick`!
      fs.unlinkSync(badEmail.email!.attachments[0]!.frozenPath);
      const missingAttReply = mgr.ingestIncomingReply({
        replyMessageId: '<reply-missing-frozen@comp-a.example.test>',
        inReplyTo: '<mismatch-email@batonpass.local>',
        from: 'alice@comp-a.example.test',
        subject: 'Re: 附件核对不匹配测试',
        bodyText: '第二页的时间可以，价格先别定',
      });
      assert.equal(missingAttReply.resolutionStatus, 'ambiguous_needs_human_pick');
      assert.ok(missingAttReply.ambiguityReasons?.some((r) => r.includes('original_attachment_missing')));

      // 4. Simulate interrupted `intent_saved` left on disk across restart -> promote to `unknown`, verify without resending!
      const erpInterrupted = mgr.stageErpItem({
        itemId: 'interrupted-erp-1',
        batchId: 'batch-mm',
        companyId: 'COMP-B',
        visitId: 'V18',
        evidenceLevel: 'independently_verified',
        environment: 'demo',
        endpointUrl: 'http://127.0.0.1:4390/api/visits',
        businessId: 'V-RECOVERED',
        fieldsToWrite: { arrivalTime: '14:00' },
      });
      mgr.previewItem(erpInterrupted.itemId);
      mgr.approveItem(erpInterrupted.itemId, { scopeSummary: 'interrupted intent_saved test' });

      // Persist an interrupted `intent_saved` state on disk (simulating SIGKILL mid-dispatch)
      const rawState = JSON.parse(fs.readFileSync(mgr.getStatePath(), 'utf8')) as {
        items: Array<Record<string, unknown>>;
      };
      const targetEntry = rawState.items.find((it) => it.itemId === erpInterrupted.itemId)!;
      targetEntry.status = 'intent_saved';
      targetEntry.txId = 'tx-interrupted-sigkill';
      fs.writeFileSync(mgr.getStatePath(), `${JSON.stringify(rawState, null, 2)}\n`, { mode: 0o600 });

      const restarted = new DeliveryStagingManager({
        stagingDir,
        operationLog: new DurableOperationLog({ logDir: opLogDir }),
        erpAdapter: {
          async writeVisit() {
            erpCalls += 1;
            return { accepted: true, serverReceipt: 'SHOULD NOT BE CALLED' };
          },
        },
        erpVerifier: {
          async getVisitByBusinessId(businessId) {
            return {
              businessId,
              companyId: 'COMP-B',
              fields: { arrivalTime: '14:00' },
              commitCount: 1,
            };
          },
        },
      });

      const rec = restarted.reconcileInterruptedDispatches();
      assert.deepEqual(rec.promotedToUnknown, [erpInterrupted.itemId]);
      assert.equal(restarted.getItem(erpInterrupted.itemId)?.status, 'unknown');

      // Resend strictly blocked
      await assert.rejects(
        () => restarted.dispatchItem(erpInterrupted.itemId),
        (err: unknown) =>
          err instanceof DeliveryStagingError && err.code === 'DUPLICATE_DISPATCH_BLOCKED',
      );
      assert.equal(erpCalls, 1);

      // Independent verification confirms remote record -> `unknown -> verified` with ZERO resends!
      const recoveredVerify = await restarted.verifyDeliveryItem(erpInterrupted.itemId);
      assert.equal(recoveredVerify.verified, true);
      assert.equal(recoveredVerify.status, 'verified');
      assert.equal(erpCalls, 1);
    });
  });
});
