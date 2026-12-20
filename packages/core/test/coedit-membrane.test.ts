import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { VmCoEditLockItem } from '@batonpass/protocol';
import {
  CoEditMembraneTracker,
  detectCoEditCommandConflict,
  parseEditorLockRelativePath,
} from '../src/coedit-membrane.js';
import { MEMBRANE_INBOX_MOUNT_NAME } from '../src/file-membrane.js';
import { GUEST_SHARED_FILES_ROOT } from '../src/folder-handoff.js';

function withTempDir(fn: (dir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-coedit-test-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('parseEditorLockRelativePath recognizes Office, LibreOffice, Vim, and Emacs lock files', () => {
  assert.deepEqual(parseEditorLockRelativePath('~$Budget.xlsx'), {
    isLockFile: true,
    targetRelativePath: 'Budget.xlsx',
    editorKind: 'office',
  });
  assert.deepEqual(parseEditorLockRelativePath('docs/~$Proposal.docx'), {
    isLockFile: true,
    targetRelativePath: 'docs/Proposal.docx',
    editorKind: 'office',
  });
  assert.deepEqual(parseEditorLockRelativePath('.~lock.Budget.xlsx#'), {
    isLockFile: true,
    targetRelativePath: 'Budget.xlsx',
    editorKind: 'libreoffice',
  });
  assert.deepEqual(parseEditorLockRelativePath('src/.app.ts.swp'), {
    isLockFile: true,
    targetRelativePath: 'src/app.ts',
    editorKind: 'vim',
  });
  assert.deepEqual(parseEditorLockRelativePath('src/.app.ts.swo'), {
    isLockFile: true,
    targetRelativePath: 'src/app.ts',
    editorKind: 'vim',
  });
  assert.deepEqual(parseEditorLockRelativePath('.#notes.py'), {
    isLockFile: true,
    targetRelativePath: 'notes.py',
    editorKind: 'emacs',
  });
  assert.deepEqual(parseEditorLockRelativePath('src/app.ts'), { isLockFile: false });
});

test('CoEditMembraneTracker tracks editor locks, recent-save TTL, Agent self-write grace, and sanitized diff previews', () => {
  withTempDir((root) => {
    let clock = 1_700_000_000_000;
    const tracker = new CoEditMembraneTracker({
      recentSaveLockTtlMs: 12_000,
      agentExecGraceMs: 1_500,
      now: () => clock,
    });

    try {
      // 1. Editor lock file appears & clears when removed
      const wordLockPath = path.join(root, '~$Report.docx');
      fs.writeFileSync(wordLockPath, 'lock', 'utf8');
      tracker.handleFsEvent({ mountName: 'Docs', hostRootDir: root, relativePath: '~$Report.docx' });
      let locks = tracker.getActiveLocks();
      assert.equal(locks.length, 1);
      assert.equal(locks[0]!.reason, 'editor_lock');
      assert.equal(locks[0]!.guestPath, `${GUEST_SHARED_FILES_ROOT}/Docs/Report.docx`);
      assert.equal(tracker.getRecentDiffs().length, 0, 'Temp lock file must not spam recentDiffs');

      fs.unlinkSync(wordLockPath);
      tracker.handleFsEvent({ mountName: 'Docs', hostRootDir: root, relativePath: '~$Report.docx' });
      assert.equal(tracker.getActiveLocks().length, 0);

      // 2. Host save emits recent_save lock (12s TTL) + redacted diff preview (<= 600 chars)
      const cfgPath = path.join(root, 'notes.md');
      tracker.seedFileText('Docs', 'notes.md', 'Line 1\nPrice: 100\n');
      fs.writeFileSync(cfgPath, 'Line 1\nPrice: 88\nAPI_KEY=sk-proj-secretvalue1234567890\n', 'utf8');
      tracker.handleFsEvent({ mountName: 'Docs', hostRootDir: root, relativePath: 'notes.md' });

      locks = tracker.getActiveLocks();
      assert.equal(locks.length, 1);
      assert.equal(locks[0]!.reason, 'recent_save');
      assert.equal(locks[0]!.expiresAt, clock + 12_000);

      const diffs = tracker.getRecentDiffs();
      assert.equal(diffs.length, 1);
      assert.equal(diffs[0]!.changeType, 'modified');
      assert.equal(diffs[0]!.privacyRedacted, true);
      assert.ok(diffs[0]!.diffPreview && diffs[0]!.diffPreview.length <= 600);
      assert.ok(!diffs[0]!.diffPreview.includes('sk-proj-secretvalue'), 'Inline secret must be redacted');
      assert.ok(diffs[0]!.diffPreview.includes('[REDACTED]'));
      assert.ok(diffs[0]!.diffPreview.includes('Price: 88'));

      // Acknowledge diff
      assert.equal(tracker.ackDiffs([diffs[0]!.id]), true);
      assert.equal(tracker.getRecentDiffs()[0]!.status, 'acknowledged');

      // 3. Sensitive filename (.env) NEVER reads contents
      const envPath = path.join(root, '.env');
      fs.writeFileSync(envPath, 'SUPER_SECRET=hunter2-never-leak\n', 'utf8');
      tracker.handleFsEvent({ mountName: 'Docs', hostRootDir: root, relativePath: '.env' });
      const envDiff = tracker.getRecentDiffs().find((d) => d.relativePath === '.env');
      assert.ok(envDiff);
      assert.equal(envDiff.privacyRedacted, true);
      assert.equal(envDiff.diffPreview, undefined);

      // 4. Ignored mount (`BatonPass Inbox`) and `.git` never create locks or diffs
      const inboxFile = path.join(root, 'dropped.txt');
      fs.writeFileSync(inboxFile, 'hi', 'utf8');
      tracker.handleFsEvent({
        mountName: MEMBRANE_INBOX_MOUNT_NAME,
        hostRootDir: root,
        relativePath: 'dropped.txt',
      });
      tracker.handleFsEvent({ mountName: 'Docs', hostRootDir: root, relativePath: '.git/index' });
      assert.equal(
        tracker.getActiveLocks().some((l) => l.mountName === MEMBRANE_INBOX_MOUNT_NAME),
        false,
      );

      // 5. Agent self-write suppression during vm.exec + 1.5s grace window
      clock += 15_000; // expire prior locks
      assert.equal(tracker.getActiveLocks().length, 0);

      tracker.setAgentExecActive(true);
      fs.writeFileSync(path.join(root, 'agent-out.txt'), 'written by agent\n', 'utf8');
      tracker.handleFsEvent({ mountName: 'Docs', hostRootDir: root, relativePath: 'agent-out.txt' });
      assert.equal(tracker.getActiveLocks().length, 0, 'Active vm.exec must suppress self-lock');

      tracker.setAgentExecActive(false);
      clock += 800; // still inside 1.5s grace window
      tracker.handleFsEvent({ mountName: 'Docs', hostRootDir: root, relativePath: 'agent-out.txt' });
      assert.equal(tracker.getActiveLocks().length, 0, '1.5s post-exec grace window must suppress self-lock');

      clock += 1_000; // past 1.5s grace window -> human save now locks again
      tracker.handleFsEvent({ mountName: 'Docs', hostRootDir: root, relativePath: 'agent-out.txt' });
      assert.equal(tracker.getActiveLocks().length, 1);
    } finally {
      tracker.dispose();
    }
  });
});

test('detectCoEditCommandConflict blocks mutating shell commands on locked files while allowing read-only inspection', () => {
  const now = 1_700_000_010_000;
  const locks: VmCoEditLockItem[] = [
    {
      guestPath: `${GUEST_SHARED_FILES_ROOT}/Project/docs/budget.xlsx`,
      mountName: 'Project',
      relativePath: 'docs/budget.xlsx',
      reason: 'editor_lock',
      lockedAt: now - 2_000,
      expiresAt: now + 60_000,
    },
    {
      guestPath: `${GUEST_SHARED_FILES_ROOT}/Project/README.md`,
      mountName: 'Project',
      relativePath: 'README.md',
      reason: 'recent_save',
      lockedAt: now - 1_000,
      expiresAt: now + 11_000,
    },
  ];

  // 1. Pure read-only commands MUST be permitted
  for (const safeCmd of [
    `cat "${GUEST_SHARED_FILES_ROOT}/Project/README.md"`,
    `head -n 20 README.md`,
    `grep -n "total" docs/budget.xlsx 2>/dev/null`,
    `ls -la "${GUEST_SHARED_FILES_ROOT}/Project"`,
    `git status && git diff README.md`,
  ]) {
    const res = detectCoEditCommandConflict(
      safeCmd,
      `${GUEST_SHARED_FILES_ROOT}/Project`,
      locks,
      now,
    );
    assert.equal(res.conflict, false, `Expected read-only command allowed: ${safeCmd}`);
  }

  // 2. Direct full-path mutations MUST be blocked (including spaceless POSIX redirection >file / >>file / >|file)
  for (const badCmd of [
    `echo "overwrite" > "${GUEST_SHARED_FILES_ROOT}/Project/README.md"`,
    `echo "overwrite">/Volumes/My\\ Shared\\ Files/Project/README.md`,
    `echo "append">>"${GUEST_SHARED_FILES_ROOT}/Project/README.md"`,
    `rm -f "/Volumes/My Shared Files/Project/docs/budget.xlsx"`,
    `sed -i '' 's/foo/bar/g' /Volumes/My\\ Shared\\ Files/Project/README.md`,
    `python3 -c "open('/Volumes/My Shared Files/Project/README.md','w').write('x')"`,
    `rm -rf "${GUEST_SHARED_FILES_ROOT}/Project"`,
  ]) {
    const res = detectCoEditCommandConflict(badCmd, '/tmp', locks, now);
    assert.equal(res.conflict, true, `Expected mutating command blocked: ${badCmd}`);
    assert.ok(res.reason.includes('/Volumes/My Shared Files/Project/'));
  }

  // 3. Relative mutations when cwd is inside the locked mount MUST be blocked (including spaceless >file / >>file / >|file)
  const cwdMount = `${GUEST_SHARED_FILES_ROOT}/Project`;
  assert.equal(detectCoEditCommandConflict('echo x >> README.md', cwdMount, locks, now).conflict, true);
  assert.equal(detectCoEditCommandConflict('echo x >README.md', cwdMount, locks, now).conflict, true);
  assert.equal(detectCoEditCommandConflict('echo x>>README.md', cwdMount, locks, now).conflict, true);
  assert.equal(detectCoEditCommandConflict('echo x>|docs/budget.xlsx', cwdMount, locks, now).conflict, true);
  assert.equal(detectCoEditCommandConflict('mv docs/budget.xlsx docs/old.xlsx', cwdMount, locks, now).conflict, true);
  assert.equal(detectCoEditCommandConflict('rm -rf .', cwdMount, locks, now).conflict, true);

  // 4. Editing an unrelated file in the same mount MUST be permitted
  assert.equal(
    detectCoEditCommandConflict('echo ok > other-file.txt', cwdMount, locks, now).conflict,
    false,
  );
  // 5. Same filename in /tmp (outside shared mount) MUST NOT false-positive
  assert.equal(
    detectCoEditCommandConflict('echo ok > README.md', '/tmp', locks, now).conflict,
    false,
  );
  // 6. Expired lock MUST NOT block
  assert.equal(
    detectCoEditCommandConflict('echo x > README.md', cwdMount, locks, now + 120_000).conflict,
    false,
  );
});
