import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import net from 'node:net';
import { describe, it } from 'node:test';
import {
  LoopbackDemoErpServer,
  TestErpError,
  type ErpServerStats,
  type ErpVisitRecord,
} from '../src/test-erp-server.js';
import {
  LoopbackTestSmtpServer,
  TestSmtpError,
  sendRawSmtpMail,
  sendSmtpMail,
  type SmtpMessageSummary,
  type StoredSmtpReply,
} from '../src/test-smtp-server.js';

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Creates a realistic binary payload with ZIP/XLSX magic header (`PK\x03\x04`),
 * full 0x00..0xFF byte range, CRLF sequences, and high bytes so Base64 round-trip
 * fidelity is strictly verified byte-for-byte.
 */
function makeBinaryXlsxSample(label: string): Buffer {
  const header = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]);
  const allByteValues = Buffer.alloc(256);
  for (let i = 0; i < 256; i += 1) {
    allByteValues[i] = i;
  }
  const crlfDots = Buffer.from('\r\n.\r\n..dot-line\r\n' + label + '\r\n', 'utf8');
  const trailer = Buffer.from([0x50, 0x4b, 0x05, 0x06, 0x00, 0x00, 0x00, 0x00]);
  return Buffer.concat([header, allByteValues, crlfDots, allByteValues, trailer]);
}

describe('M3 Loopback Test SMTP Server + Independent HTTP Read-Back + Zero-Dep Client', () => {
  it('strictly refuses any non-127.0.0.1 host for both server bind and SMTP client sends', async () => {
    for (const badHost of ['0.0.0.0', '::', '::1', 'localhost', '192.168.1.50', 'example.com', '']) {
      assert.throws(
        () => new LoopbackTestSmtpServer({ host: badHost }),
        (err: unknown) => err instanceof TestSmtpError && err.code === 'NON_LOOPBACK_HOST',
      );
      await assert.rejects(
        () =>
          sendSmtpMail({
            host: badHost,
            port: 2525,
            envelopeFrom: 'host@batonpass.local',
            envelopeTo: ['alice@company-a.test'],
            subject: 'Should fail',
            bodyText: 'Blocked',
          }),
        (err: unknown) => err instanceof TestSmtpError && err.code === 'NON_LOOPBACK_HOST',
      );
      await assert.rejects(
        () =>
          sendRawSmtpMail({
            host: badHost,
            port: 2525,
            envelopeFrom: 'host@batonpass.local',
            envelopeTo: ['alice@company-a.test'],
            rawMessage: 'Subject: Blocked\r\n\r\nNo',
          }),
        (err: unknown) => err instanceof TestSmtpError && err.code === 'NON_LOOPBACK_HOST',
      );
    }
  });

  it('delivers two company emails with binary .xlsx and UTF-8 text attachments to isolated inboxes and verifies byte-for-byte via independent HTTP read-back', async () => {
    const server = new LoopbackTestSmtpServer();
    const addr = await server.start();
    try {
      assert.equal(addr.host, '127.0.0.1');
      assert.ok(addr.smtpPort > 0);
      assert.ok(addr.httpPort > 0);

      const companyAXlsx = makeBinaryXlsxSample('company-a-V17-09:30-楼后3分钟');
      const companyANotes = Buffer.from(
        '公司A 拜访清单\n时间：09:30\n入口：楼后访客入口（步行 3 分钟）\n备注：带访客证\n',
        'utf8',
      );
      const companyBXlsx = makeBinaryXlsxSample('company-b-V18-14:00-正门');

      // Send email #1 to Company A (with CC and BCC, plus binary .xlsx + UTF-8 .txt attachments)
      const sendA = await sendSmtpMail({
        host: '127.0.0.1',
        port: addr.smtpPort,
        envelopeFrom: 'host-adapter@batonpass.local',
        envelopeTo: ['ops@company-a.test'],
        cc: ['coordinator@company-a.test'],
        bcc: ['audit-bcc@batonpass.local'],
        subject: '拜访确认 - 公司A（V17 访客入口）',
        bodyText: '您好，附件为公司A 专属拜访表（09:30 到达，楼后访客入口步行 3 分钟）。',
        messageId: '<visit-v17-company-a@batonpass.local>',
        attachments: [
          {
            filename: '公司A-拜访路线.xlsx',
            contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            content: companyAXlsx,
          },
          {
            filename: 'visit-notes-a.txt',
            contentType: 'text/plain',
            content: companyANotes,
          },
        ],
      });
      assert.equal(sendA.accepted, true);
      assert.equal(sendA.lastCode, 250);
      assert.equal(sendA.messageId, '<visit-v17-company-a@batonpass.local>');
      assert.deepEqual(sendA.envelopeRecipients, [
        'ops@company-a.test',
        'coordinator@company-a.test',
        'audit-bcc@batonpass.local',
      ]);

      // Send email #2 to Company B (isolated recipient & own attachment only)
      const sendB = await sendSmtpMail({
        host: '127.0.0.1',
        port: addr.smtpPort,
        envelopeFrom: 'host-adapter@batonpass.local',
        envelopeTo: ['contact@company-b.test'],
        subject: '拜访确认 - 公司B（V18）',
        bodyText: '您好，附件为公司B 专属拜访表（14:00 到达）。',
        messageId: 'visit-v18-company-b@batonpass.local',
        attachments: [
          {
            filename: 'company-b-schedule.xlsx',
            contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            content: companyBXlsx,
          },
        ],
      });
      assert.equal(sendB.accepted, true);
      assert.equal(sendB.lastCode, 250);
      assert.equal(sendB.messageId, '<visit-v18-company-b@batonpass.local>');

      // Independent HTTP read-back: Company A inbox has strictly 1 email (never Company B's)
      const inboxARes = await fetch(
        `${addr.httpBaseUrl}/inboxes/${encodeURIComponent('ops@company-a.test')}`,
      );
      assert.equal(inboxARes.status, 200);
      const inboxA = (await inboxARes.json()) as {
        recipient: string;
        count: number;
        messages: SmtpMessageSummary[];
      };
      assert.equal(inboxA.recipient, 'ops@company-a.test');
      assert.equal(inboxA.count, 1);
      const msgA = inboxA.messages[0]!;
      assert.equal(msgA.messageId, '<visit-v17-company-a@batonpass.local>');
      assert.equal(msgA.from, 'host-adapter@batonpass.local');
      assert.deepEqual(msgA.to, ['ops@company-a.test']);
      assert.deepEqual(msgA.cc, ['coordinator@company-a.test']);
      assert.equal(msgA.subject, '拜访确认 - 公司A（V17 访客入口）');
      assert.equal(msgA.bodyText, '您好，附件为公司A 专属拜访表（09:30 到达，楼后访客入口步行 3 分钟）。');
      assert.equal(msgA.attachments.length, 2);
      assert.equal(msgA.attachments[0]!.filename, '公司A-拜访路线.xlsx');
      assert.equal(msgA.attachments[0]!.byteLength, companyAXlsx.length);
      assert.equal(msgA.attachments[0]!.sha256, sha256(companyAXlsx));
      assert.equal(msgA.attachments[1]!.filename, 'visit-notes-a.txt');
      assert.equal(msgA.attachments[1]!.byteLength, companyANotes.length);
      assert.equal(msgA.attachments[1]!.sha256, sha256(companyANotes));

      // Verify CC and BCC recipients each got the message in their own isolated inbox,
      // and BCC address is NOT leaked in visible To/Cc headers!
      const inboxCcRes = await fetch(
        `${addr.httpBaseUrl}/inboxes/${encodeURIComponent('coordinator@company-a.test')}`,
      );
      const inboxCc = (await inboxCcRes.json()) as { count: number; messages: SmtpMessageSummary[] };
      assert.equal(inboxCc.count, 1);
      assert.equal(inboxCc.messages[0]!.messageId, msgA.messageId);

      const inboxBccRes = await fetch(
        `${addr.httpBaseUrl}/inboxes/${encodeURIComponent('audit-bcc@batonpass.local')}`,
      );
      const inboxBcc = (await inboxBccRes.json()) as { count: number; messages: SmtpMessageSummary[] };
      assert.equal(inboxBcc.count, 1);
      assert.equal(inboxBcc.messages[0]!.to.includes('audit-bcc@batonpass.local'), false);
      assert.equal(inboxBcc.messages[0]!.cc.includes('audit-bcc@batonpass.local'), false);

      // Independent HTTP read-back: Company B inbox has strictly 1 email (isolated from Company A)
      const inboxBRes = await fetch(
        `${addr.httpBaseUrl}/inboxes/${encodeURIComponent('contact@company-b.test')}`,
      );
      const inboxB = (await inboxBRes.json()) as { count: number; messages: SmtpMessageSummary[] };
      assert.equal(inboxB.count, 1);
      assert.equal(inboxB.messages[0]!.messageId, '<visit-v18-company-b@batonpass.local>');
      assert.equal(inboxB.messages[0]!.attachments.length, 1);
      assert.equal(inboxB.messages[0]!.attachments[0]!.sha256, sha256(companyBXlsx));

      // Independent HTTP read-back: GET /messages/:messageId (works both with and without angle brackets)
      const msgDetailRes = await fetch(
        `${addr.httpBaseUrl}/messages/${encodeURIComponent('visit-v17-company-a@batonpass.local')}`,
      );
      assert.equal(msgDetailRes.status, 200);
      const msgDetail = (await msgDetailRes.json()) as SmtpMessageSummary & {
        headers: Record<string, string>;
        rawSize: number;
        rawSha256: string;
      };
      assert.equal(msgDetail.messageId, '<visit-v17-company-a@batonpass.local>');
      assert.equal(msgDetail.bodyText, msgA.bodyText);
      assert.ok(msgDetail.rawSize > companyAXlsx.length);
      assert.match(msgDetail.rawSha256, /^[0-9a-f]{64}$/);

      // Independent HTTP read-back: binary attachment stream + X-Attachment-Sha256 exact match
      const attA0Res = await fetch(
        `${addr.httpBaseUrl}/messages/${encodeURIComponent(msgA.messageId)}/attachments/0`,
      );
      assert.equal(attA0Res.status, 200);
      assert.equal(
        attA0Res.headers.get('content-type'),
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      assert.equal(attA0Res.headers.get('x-attachment-sha256'), sha256(companyAXlsx));
      const attA0Bytes = Buffer.from(await attA0Res.arrayBuffer());
      assert.equal(Buffer.compare(attA0Bytes, companyAXlsx), 0);

      const attA1Res = await fetch(
        `${addr.httpBaseUrl}/messages/${encodeURIComponent(msgA.messageId)}/attachments/1`,
      );
      assert.equal(attA1Res.status, 200);
      assert.equal(attA1Res.headers.get('x-attachment-sha256'), sha256(companyANotes));
      const attA1Bytes = Buffer.from(await attA1Res.arrayBuffer());
      assert.equal(Buffer.compare(attA1Bytes, companyANotes), 0);

      const attB0Res = await fetch(
        `${addr.httpBaseUrl}/messages/${encodeURIComponent('<visit-v18-company-b@batonpass.local>')}/attachments/0`,
      );
      assert.equal(attB0Res.status, 200);
      assert.equal(attB0Res.headers.get('x-attachment-sha256'), sha256(companyBXlsx));
      const attB0Bytes = Buffer.from(await attB0Res.arrayBuffer());
      assert.equal(Buffer.compare(attB0Bytes, companyBXlsx), 0);

      // Non-existent inbox returns count 0 (never leaks other companies' mail)
      const unknownInboxRes = await fetch(
        `${addr.httpBaseUrl}/inboxes/${encodeURIComponent('nobody@other.test')}`,
      );
      assert.equal(unknownInboxRes.status, 200);
      const unknownInbox = (await unknownInboxRes.json()) as { count: number; messages: unknown[] };
      assert.equal(unknownInbox.count, 0);
      assert.deepEqual(unknownInbox.messages, []);

      // POST /replies & GET /replies (off-desk recipient reply simulation)
      const postReplyRes = await fetch(`${addr.httpBaseUrl}/replies`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: 'ops@company-a.test',
          to: 'host-adapter@batonpass.local',
          subject: 'Re: 拜访确认 - 公司A（V17 访客入口）',
          bodyText: '附件第 2 页的时间 09:30 我们认可，但价格部分待复议未决。',
          inReplyTo: '<visit-v17-company-a@batonpass.local>',
          references: ['<visit-v17-company-a@batonpass.local>'],
        }),
      });
      assert.equal(postReplyRes.status, 201);
      const createdReply = (await postReplyRes.json()) as StoredSmtpReply;
      assert.equal(createdReply.from, 'ops@company-a.test');
      assert.deepEqual(createdReply.to, ['host-adapter@batonpass.local']);
      assert.equal(createdReply.inReplyTo, '<visit-v17-company-a@batonpass.local>');
      assert.deepEqual(createdReply.references, ['<visit-v17-company-a@batonpass.local>']);

      const getRepliesRes = await fetch(
        `${addr.httpBaseUrl}/replies?inReplyTo=${encodeURIComponent('<visit-v17-company-a@batonpass.local>')}`,
      );
      assert.equal(getRepliesRes.status, 200);
      const repliesPayload = (await getRepliesRes.json()) as {
        count: number;
        replies: StoredSmtpReply[];
      };
      assert.equal(repliesPayload.count, 1);
      assert.equal(repliesPayload.replies[0]!.replyId, createdReply.replyId);
      assert.equal(
        repliesPayload.replies[0]!.bodyText,
        '附件第 2 页的时间 09:30 我们认可，但价格部分待复议未决。',
      );
    } finally {
      await server.close();
    }
  });

  it('handles RFC 5321 dot-stuffing transparency, RSET, NOOP, HELO, and In-Reply-To/References headers over raw SMTP', async () => {
    const server = new LoopbackTestSmtpServer();
    const addr = await server.start();
    try {
      // 1. Verify dot-stuffing transparency via sendRawSmtpMail (lines starting with '.' and '..')
      const rawBodyWithDots = [
        'From: sender@batonpass.local',
        'To: receiver@company-a.test',
        'Subject: Dot transparency test',
        'Message-ID: <dot-test-01@batonpass.local>',
        'In-Reply-To: <parent-00@batonpass.local>',
        'References: <root-00@batonpass.local> <parent-00@batonpass.local>',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Line 1',
        '.single-leading-dot',
        '..double-leading-dot',
        '.',
        'Final line after lone dot',
      ].join('\r\n');

      const rawRes = await sendRawSmtpMail({
        host: '127.0.0.1',
        port: addr.smtpPort,
        envelopeFrom: 'sender@batonpass.local',
        envelopeTo: ['receiver@company-a.test'],
        rawMessage: rawBodyWithDots,
      });
      assert.equal(rawRes.accepted, true);
      assert.equal(rawRes.lastCode, 250);

      const stored = server.getMessage('<dot-test-01@batonpass.local>');
      assert.ok(stored);
      assert.equal(stored.inReplyTo, '<parent-00@batonpass.local>');
      assert.deepEqual(stored.references, [
        '<root-00@batonpass.local>',
        '<parent-00@batonpass.local>',
      ]);
      assert.equal(
        stored.bodyText.replace(/\r\n/g, '\n').trimEnd(),
        ['Line 1', '.single-leading-dot', '..double-leading-dot', '.', 'Final line after lone dot'].join(
          '\n',
        ),
      );

      // 2. Verify raw TCP commands HELO, NOOP, RSET cancel aborted transaction cleanly
      const transcript = await new Promise<string>((resolve, reject) => {
        const socket = net.createConnection({ host: '127.0.0.1', port: addr.smtpPort });
        let out = '';
        const steps = [
          'HELO test.local\r\n',
          'NOOP\r\n',
          'MAIL FROM:<ghost@batonpass.local>\r\n',
          'RCPT TO:<never-delivered@company-a.test>\r\n',
          'RSET\r\n',
          'QUIT\r\n',
        ];
        let stepIdx = 0;
        let lineBuf = '';
        socket.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          out += text;
          lineBuf += text;
          if (lineBuf.includes('\r\n')) {
            lineBuf = '';
            if (stepIdx < steps.length) {
              socket.write(steps[stepIdx]!);
              stepIdx += 1;
            }
          }
        });
        socket.on('end', () => resolve(out));
        socket.on('error', reject);
      });
      assert.match(transcript, /220 127\.0\.0\.1/);
      assert.match(transcript, /250 127\.0\.0\.1 Hello test\.local/);
      assert.match(transcript, /221 2\.0\.0 Bye/);
      assert.equal(server.getInbox('never-delivered@company-a.test').length, 0);
    } finally {
      await server.close();
      // Idempotent close should never throw
      await server.close();
    }
  });

  it('preserves large multi-frame binary attachments (~160 KiB) and plain no-attachment UTF-8 messages cleanly', async () => {
    const server = new LoopbackTestSmtpServer({ host: '127.0.0.1', port: 0, httpPort: 0 });
    const addr = await server.start();
    try {
      // 1. Plain email with zero attachments
      const plainRes = await sendSmtpMail({
        host: '127.0.0.1',
        port: addr.smtpPort,
        envelopeFrom: 'host@batonpass.local',
        envelopeTo: ['plain@company-c.test'],
        subject: '纯文本通知',
        bodyText: '第一行\n.以点开头的行\n第三行',
        messageId: '<plain-utf8-01@batonpass.local>',
      });
      assert.equal(plainRes.accepted, true);
      const plainMsg = server.getMessage('<plain-utf8-01@batonpass.local>');
      assert.ok(plainMsg);
      assert.equal(plainMsg.bodyText, '第一行\n.以点开头的行\n第三行');
      assert.equal(plainMsg.attachments.length, 0);

      // 2. Large binary attachment (~160 KiB) spanning many TCP chunks
      const largeBuf = Buffer.alloc(160 * 1024);
      for (let i = 0; i < largeBuf.length; i += 1) {
        largeBuf[i] = (i * 31 + 17) & 0xff;
      }
      const largeRes = await sendSmtpMail({
        host: '127.0.0.1',
        port: addr.smtpPort,
        envelopeFrom: 'host@batonpass.local',
        envelopeTo: ['large@company-c.test'],
        subject: '大附件测试',
        bodyText: '详见大体积二进制附件',
        messageId: '<large-bin-02@batonpass.local>',
        attachments: [
          {
            filename: 'large-workbook.xlsx',
            contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            content: largeBuf,
          },
        ],
      });
      assert.equal(largeRes.accepted, true);

      const attRes = await fetch(
        `${addr.httpBaseUrl}/messages/${encodeURIComponent('<large-bin-02@batonpass.local>')}/attachments/0`,
      );
      assert.equal(attRes.status, 200);
      assert.equal(attRes.headers.get('x-attachment-sha256'), sha256(largeBuf));
      const fetchedBytes = Buffer.from(await attRes.arrayBuffer());
      assert.equal(fetchedBytes.length, largeBuf.length);
      assert.equal(Buffer.compare(fetchedBytes, largeBuf), 0);
    } finally {
      await server.close();
    }
  });
});

describe('M3 Loopback Demo ERP Server (Idempotency + Fault Injection + 127.0.0.1 Enforcement)', () => {
  it('strictly refuses any non-127.0.0.1 bind host', () => {
    for (const badHost of ['0.0.0.0', '::', '::1', 'localhost', '10.0.0.5', '']) {
      assert.throws(
        () => new LoopbackDemoErpServer({ host: badHost }),
        (err: unknown) => err instanceof TestErpError && err.code === 'NON_LOOPBACK_HOST',
      );
    }
  });

  it('commits visit #1, injects commit_then_timeout on visit #2, confirms exactly 2 committed records via independent GET without resend, and enforces true idempotency + 409 conflict', async () => {
    const erp = new LoopbackDemoErpServer();
    const addr = await erp.start();
    try {
      assert.equal(addr.host, '127.0.0.1');
      assert.ok(addr.port > 0);

      // 0. Validation: missing Idempotency-Key or required body fields return 400
      const missingKeyRes = await fetch(`${addr.baseUrl}/api/visits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          businessId: 'V17',
          companyId: 'company-a',
          fields: { arrivalTime: '09:30' },
        }),
      });
      assert.equal(missingKeyRes.status, 400);

      const missingFieldsRes = await fetch(`${addr.baseUrl}/api/visits`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem-invalid-00',
        },
        body: JSON.stringify({ businessId: 'V17', companyId: 'company-a' }),
      });
      assert.equal(missingFieldsRes.status, 400);

      // 1. Configure Codex §6.1 fault injection on 2nd visit (V18): commit_then_timeout with delayMs
      erp.setFaultRule({
        businessId: 'V18',
        mode: 'commit_then_timeout',
        delayMs: 400,
      });

      // 2. Write visit #1 (V17, Company A) — succeeds cleanly with 201
      const v17Payload = {
        businessId: 'V17',
        companyId: 'company-a',
        fields: {
          arrivalTime: '09:30',
          walkingSegment: '楼后 3 分钟',
          notes: '带访客证',
        },
      };
      const res1 = await fetch(`${addr.baseUrl}/api/visits`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem-v17-001',
        },
        body: JSON.stringify(v17Payload),
      });
      assert.equal(res1.status, 201);
      const body1 = (await res1.json()) as {
        replayed: boolean;
        record: ErpVisitRecord;
        committedCount: number;
      };
      assert.equal(body1.replayed, false);
      assert.equal(body1.committedCount, 1);
      assert.equal(body1.record.businessId, 'V17');
      assert.equal(body1.record.version, 1);
      assert.equal(body1.record.commitCount, 1);

      // 3. Write visit #2 (V18, Company B) — server commits then hangs/drops socket;
      // client experiences a real timeout (unknown outcome!)
      const v18Payload = {
        businessId: 'V18',
        companyId: 'company-b',
        fields: {
          arrivalTime: '14:00',
          walkingSegment: '正门 5 分钟',
          notes: '前台换证',
        },
      };
      await assert.rejects(
        () =>
          fetch(`${addr.baseUrl}/api/visits`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Idempotency-Key': 'idem-v18-002',
            },
            body: JSON.stringify(v18Payload),
            signal: AbortSignal.timeout(120),
          }),
        (err: unknown) =>
          err instanceof Error &&
          (err.name === 'TimeoutError' || err.name === 'AbortError' || /fetch failed|timeout|aborted/i.test(err.message)),
      );

      // 4. Independent lookup GET /api/visits/V18 confirms V18 WAS committed (exactly 1 commit),
      // so the host adapter must transition unknown -> verified WITHOUT resending!
      const lookupV18Res = await fetch(`${addr.baseUrl}/api/visits/V18`);
      assert.equal(lookupV18Res.status, 200);
      const lookupV18 = (await lookupV18Res.json()) as {
        businessId: string;
        companyId: string;
        version: number;
        commitCount: number;
        fields: Record<string, string>;
        record: ErpVisitRecord;
        stats: {
          businessWriteAttempts: number;
          committedCount: number;
          totalWriteAttempts: number;
          idempotentHitCount: number;
        };
      };
      assert.equal(lookupV18.businessId, 'V18');
      assert.equal(lookupV18.companyId, 'company-b');
      assert.equal(lookupV18.version, 1);
      assert.equal(lookupV18.commitCount, 1);
      assert.deepEqual(lookupV18.fields, v18Payload.fields);
      assert.equal(lookupV18.stats.committedCount, 2);

      // 5. GET /api/visits verifies EXACTLY 2 records and 2 commits total (zero resends)
      const listRes = await fetch(`${addr.baseUrl}/api/visits`);
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as {
        count: number;
        committedCount: number;
        totalWriteAttempts: number;
        visits: ErpVisitRecord[];
      };
      assert.equal(listBody.count, 2);
      assert.equal(listBody.committedCount, 2);
      assert.equal(listBody.totalWriteAttempts, 2);
      assert.deepEqual(
        listBody.visits.map((v) => v.businessId).sort(),
        ['V17', 'V18'],
      );

      // 6. True idempotency: same Idempotency-Key + same payload (even with different key order!)
      // returns original record with 200 and does NOT increment committedCount
      const replayRes = await fetch(`${addr.baseUrl}/api/visits`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem-v17-001',
        },
        body: JSON.stringify({
          companyId: 'company-a',
          businessId: 'V17',
          fields: {
            notes: '带访客证',
            walkingSegment: '楼后 3 分钟',
            arrivalTime: '09:30',
          },
        }),
      });
      assert.equal(replayRes.status, 200);
      assert.equal(replayRes.headers.get('x-idempotency-replayed'), 'true');
      const replayBody = (await replayRes.json()) as {
        replayed: boolean;
        record: ErpVisitRecord;
        committedCount: number;
      };
      assert.equal(replayBody.replayed, true);
      assert.equal(replayBody.committedCount, 2);
      assert.equal(replayBody.record.version, 1);
      assert.equal(replayBody.record.commitCount, 1);

      // 7. Same Idempotency-Key + DIFFERENT payload returns 409 Conflict and does NOT mutate record
      const conflictRes = await fetch(`${addr.baseUrl}/api/visits`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem-v17-001',
        },
        body: JSON.stringify({
          businessId: 'V17',
          companyId: 'company-a',
          fields: {
            arrivalTime: '10:00',
            walkingSegment: '楼后 3 分钟',
            notes: '带访客证',
          },
        }),
      });
      assert.equal(conflictRes.status, 409);

      // Verify V17 was NOT mutated by the conflicting replay
      const verifyV17Res = await fetch(`${addr.baseUrl}/api/visits/V17`);
      const verifyV17 = (await verifyV17Res.json()) as { fields: Record<string, string> };
      assert.equal(verifyV17.fields['arrivalTime'], '09:30');

      // 8. Check GET /api/stats
      const statsRes = await fetch(`${addr.baseUrl}/api/stats`);
      assert.equal(statsRes.status, 200);
      const stats = (await statsRes.json()) as ErpServerStats;
      assert.equal(stats.totalWriteAttempts, 4); // V17 + V18 + replay + conflict
      assert.equal(stats.committedCount, 2);
      assert.equal(stats.idempotentHitCount, 1);
      assert.equal(stats.faultInjectedCount, 1);
      assert.equal(stats.conflictCount, 1);
      assert.equal(stats.uniqueBusinessCount, 2);
    } finally {
      await erp.close();
    }
  });

  it('supports reject_before_commit (returns 500 with zero storage commit) and instant socket drop commit_then_timeout via matchAttempt', async () => {
    const erp = new LoopbackDemoErpServer();
    const addr = await erp.start();
    try {
      // 1. reject_before_commit on attempt #1: returns 500 and commits NOTHING
      erp.setFaultRule({
        matchAttempt: 1,
        mode: 'reject_before_commit',
      });
      const failRes = await fetch(`${addr.baseUrl}/api/visits`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem-v99-fail',
        },
        body: JSON.stringify({
          businessId: 'V99',
          companyId: 'company-z',
          fields: { arrivalTime: '11:00' },
        }),
      });
      assert.equal(failRes.status, 500);

      // Confirm V99 does NOT exist in ERP storage and committedCount is 0
      const getMissing = await fetch(`${addr.baseUrl}/api/visits/V99`);
      assert.equal(getMissing.status, 404);
      assert.equal(erp.getStats().committedCount, 0);

      // 2. Retry with the SAME Idempotency-Key now commits on attempt #2, while commit_then_timeout drops socket
      erp.setFaultRule({
        matchAttempt: 2,
        mode: 'commit_then_timeout',
      });
      await assert.rejects(() =>
        fetch(`${addr.baseUrl}/api/visits`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': 'idem-v99-fail',
          },
          body: JSON.stringify({
            businessId: 'V99',
            companyId: 'company-z',
            fields: { arrivalTime: '11:00' },
          }),
        }),
      );

      // Confirm V99 IS now committed exactly once
      const getCommitted = await fetch(`${addr.baseUrl}/api/visits/V99`);
      assert.equal(getCommitted.status, 200);
      const record = (await getCommitted.json()) as { businessId: string; commitCount: number };
      assert.equal(record.businessId, 'V99');
      assert.equal(record.commitCount, 1);
      assert.equal(erp.getStats().committedCount, 1);
      assert.equal(erp.getStats().faultInjectedCount, 2);

      // 3. Replaying the same Idempotency-Key after commit_then_timeout returns 200 replayed without double-commit
      const replayAfterTimeout = await fetch(`${addr.baseUrl}/api/visits`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': 'idem-v99-fail',
        },
        body: JSON.stringify({
          businessId: 'V99',
          companyId: 'company-z',
          fields: { arrivalTime: '11:00' },
        }),
      });
      assert.equal(replayAfterTimeout.status, 200);
      const replayJson = (await replayAfterTimeout.json()) as {
        replayed: boolean;
        committedCount: number;
      };
      assert.equal(replayJson.replayed, true);
      assert.equal(replayJson.committedCount, 1);
      assert.equal(erp.getStats().committedCount, 1);
      assert.equal(erp.getStats().idempotentHitCount, 1);
    } finally {
      await erp.close();
      await erp.close();
    }
  });
});
