import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { FolderDiffSummary, SharedFolderGrant } from '@batonpass/protocol';
import {
  buildFolderHandoffBrief,
  buildMultiFolderHandoffBrief,
  isSensitiveHandoffFilename,
  MAX_HANDOFF_PROMPT_CHARS,
  redactInlineSecrets,
} from '../src/folder-handoff.js';

describe('folder-handoff (BatonPass Handoff Context with privacy redaction & guest path mapping)', () => {
  it('classifies sensitive filenames and redacts inline secrets comprehensively', () => {
    const mustBeSensitive = [
      '.env',
      '.env.local',
      '.env.production',
      'certs/tls.pem',
      'private/server.key',
      'bundle.p12',
      'id_rsa',
      'id_ed25519',
      'app_secret_config.json',
      'oauth_token.txt',
      'db_credentials.yaml',
      'admin_password.md',
    ];
    for (const f of mustBeSensitive) {
      assert.equal(isSensitiveHandoffFilename(f), true, `Expected sensitive filename: ${f}`);
    }

    const mustBeBenign = ['README.md', 'src/report.docx', 'src/pricing.ts', 'docs/plan.txt'];
    for (const f of mustBeBenign) {
      assert.equal(isSensitiveHandoffFilename(f), false, `Expected benign filename: ${f}`);
    }

    const raw = [
      'openai = sk-proj-1234567890abcdefghij',
      'github = ghp_abcdefghijklmnopqrstuvwxyz1234',
      'aws = AKIAIOSFODNN7EXAMPLE',
      'header = Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sig12345678',
      'db = https://alice:SuperSecretPass99@db.example.com/prod',
      'password=TopSecretValue42',
      'api_key: "my_hidden_key_777"',
    ].join('\n');

    const res = redactInlineSecrets(raw);
    assert.equal(res.redacted, true);
    assert.ok(!res.text.includes('sk-proj-1234567890abcdefghij'));
    assert.ok(!res.text.includes('ghp_abcdefghijklmnopqrstuvwxyz1234'));
    assert.ok(!res.text.includes('AKIAIOSFODNN7EXAMPLE'));
    assert.ok(!res.text.includes('eyJhbGciOiJIUzI1NiJ9'));
    assert.ok(!res.text.includes('SuperSecretPass99'));
    assert.ok(!res.text.includes('TopSecretValue42'));
    assert.ok(!res.text.includes('my_hidden_key_777'));
    assert.match(res.text, /\[REDACTED\]/);
  });

  it('builds line-level diffs, detects Office/binary files, scrubs secrets, rejects symlinks, and maps guest paths without leaking hostPath', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-handoff-'));
    try {
      const hostDir = path.join(tmpRoot, 'host-secret-username-dir', 'workspace');
      const snapDir = path.join(tmpRoot, 'snapshot');
      const outsideSecret = path.join(tmpRoot, 'outside-secret.txt');
      fs.mkdirSync(hostDir, { recursive: true });
      fs.mkdirSync(snapDir, { recursive: true });
      fs.writeFileSync(outsideSecret, 'OUTSIDE_SYMLINK_LEAK_SENTINEL');

      // 1. Modified UTF-8 text file (quote amount change)
      fs.writeFileSync(
        path.join(snapDir, 'proposal.md'),
        '# Quote\nBudget: 10000 USD\nOwner: Team\n',
      );
      fs.writeFileSync(
        path.join(hostDir, 'proposal.md'),
        '# Quote\nBudget: 8800 USD\nOwner: Team\n',
      );

      // 2. Modified Office binary (.docx)
      fs.writeFileSync(path.join(snapDir, 'report.docx'), Buffer.alloc(1024, 0x50));
      fs.writeFileSync(path.join(hostDir, 'report.docx'), Buffer.alloc(4096, 0x51));

      // 3. Added sensitive file (.env.local) — MUST NEVER be read!
      fs.writeFileSync(path.join(hostDir, '.env.local'), 'DB_URL=ENV_SECRET_SENTINEL_NEVER_SHOW');

      // 4. Added normal text file containing inline sk- & Bearer secrets — MUST redact inline!
      fs.writeFileSync(
        path.join(hostDir, 'notes.txt'),
        'Call API with sk-proj-9999888877776666 and Bearer TokEnValue123456\nKeep summary concise\n',
      );

      // 5. Symlink file pointing outside folder — MUST NOT dereference!
      fs.symlinkSync(outsideSecret, path.join(hostDir, 'evil-link.txt'));

      // 6. Deleted UTF-8 text file
      fs.writeFileSync(path.join(snapDir, 'obsolete.txt'), 'line1\nline2\n');

      // 7. Extensionless binary file containing NUL bytes
      fs.writeFileSync(path.join(hostDir, 'rawblob'), Buffer.from([0x00, 0x01, 0x02, 0xff]));

      const grant: SharedFolderGrant = {
        id: 'grant_1',
        hostPath: hostDir,
        mountName: 'ProjectAlpha',
        mode: 'rw',
        enabled: true,
        addedAt: Date.now(),
        lastSnapshotId: 'snap_1',
      };

      const diff: FolderDiffSummary = {
        modified: ['proposal.md', 'report.docx'],
        added: ['.env.local', 'notes.txt', 'evil-link.txt', 'rawblob', '../traversal.txt'],
        deleted: ['obsolete.txt'],
        skippedGit: true,
      };

      const brief = buildFolderHandoffBrief({ grant, diff, snapshotPath: snapDir });
      assert.equal(brief.folders.length, 1);
      const section = brief.folders[0]!;
      assert.equal(section.guestRoot, '/Volumes/My Shared Files/ProjectAlpha');
      assert.equal(section.skippedGit, true);

      // Traversal path was dropped cleanly
      assert.ok(!section.entries.some((e) => e.relPath.includes('..')));

      // Text diff
      const proposal = section.entries.find((e) => e.relPath === 'proposal.md');
      assert.ok(proposal);
      assert.equal(proposal.guestPath, '/Volumes/My Shared Files/ProjectAlpha/proposal.md');
      assert.equal(proposal.binary, false);
      assert.equal(proposal.redacted, false);
      assert.deepEqual(proposal.lineStats, { added: 1, removed: 1 });
      assert.match(proposal.excerpt ?? '', /10000 USD.*8800 USD/);

      // Office binary
      const report = section.entries.find((e) => e.relPath === 'report.docx');
      assert.ok(report);
      assert.equal(report.binary, true);
      assert.equal(report.sizeBytes, 4096);
      assert.match(report.excerpt ?? '', /文档已更新.*4 KB/);

      // Extensionless binary
      const rawblob = section.entries.find((e) => e.relPath === 'rawblob');
      assert.ok(rawblob);
      assert.equal(rawblob.binary, true);

      // Sensitive filename
      const envEntry = section.entries.find((e) => e.relPath === '.env.local');
      assert.ok(envEntry);
      assert.equal(envEntry.redacted, true);
      assert.equal(envEntry.excerpt, '（敏感文件，内容已脱敏）');

      // Inline secrets scrubbed
      const notes = section.entries.find((e) => e.relPath === 'notes.txt');
      assert.ok(notes);
      assert.equal(notes.redacted, true);
      assert.ok(!brief.promptText.includes('sk-proj-9999888877776666'));
      assert.ok(!brief.promptText.includes('TokEnValue123456'));
      assert.ok(!brief.promptText.includes('ENV_SECRET_SENTINEL_NEVER_SHOW'));
      assert.ok(!brief.promptText.includes('OUTSIDE_SYMLINK_LEAK_SENTINEL'));

      // Host path NEVER leaks into promptText
      assert.ok(!brief.promptText.includes('host-secret-username-dir'));
      assert.ok(brief.promptText.includes('/Volumes/My Shared Files/ProjectAlpha'));
      assert.ok(brief.promptText.includes('[BatonPass 交接同步]'));
      assert.ok(brief.promptText.includes('保留我的修改，不要覆写'));
      assert.ok(brief.promptText.length <= MAX_HANDOFF_PROMPT_CHARS);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('aggregates multiple folders, caps details at 12 with overflow summary, and enforces <= 3000 chars', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-handoff-multi-'));
    try {
      const dirA = path.join(tmpRoot, 'a');
      const dirB = path.join(tmpRoot, 'b');
      const snapA = path.join(tmpRoot, 'snapA');
      const snapB = path.join(tmpRoot, 'snapB');
      fs.mkdirSync(dirA, { recursive: true });
      fs.mkdirSync(dirB, { recursive: true });
      fs.mkdirSync(snapA, { recursive: true });
      fs.mkdirSync(snapB, { recursive: true });

      const addedA: string[] = [];
      for (let i = 1; i <= 10; i += 1) {
        const name = `file_long_segment_${i}_${'x'.repeat(40)}.txt`;
        fs.writeFileSync(path.join(dirA, name), `Content line ${i}\n`);
        addedA.push(name);
      }
      const addedB: string[] = [];
      for (let i = 1; i <= 8; i += 1) {
        const name = `doc_${i}.md`;
        fs.writeFileSync(path.join(dirB, name), `Doc B ${i}\n`);
        addedB.push(name);
      }

      const brief = buildMultiFolderHandoffBrief([
        {
          grant: {
            id: 'gA',
            hostPath: dirA,
            mountName: 'WorkspaceA',
            mode: 'rw',
            enabled: true,
            addedAt: 1,
          },
          diff: { added: addedA, modified: [], deleted: [], skippedGit: true },
          snapshotPath: snapA,
        },
        {
          grant: {
            id: 'gB',
            hostPath: dirB,
            mountName: 'WorkspaceB',
            mode: 'rw',
            enabled: true,
            addedAt: 2,
          },
          diff: { added: addedB, modified: [], deleted: [], skippedGit: true },
          snapshotPath: snapB,
        },
      ]);

      assert.equal(brief.folders.length, 2);
      assert.equal(brief.totalChangedCount, 18);
      assert.ok(brief.promptText.includes('/Volumes/My Shared Files/WorkspaceA'));
      assert.ok(brief.promptText.includes('/Volumes/My Shared Files/WorkspaceB'));
      assert.match(brief.promptText, /另有 \d+ 项改动未展开/);
      assert.ok(brief.promptText.length <= MAX_HANDOFF_PROMPT_CHARS);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
