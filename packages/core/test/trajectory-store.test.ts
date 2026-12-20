import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ApfsFolderTimeMachine,
  MAX_CHECKPOINTS,
  MAX_DEMONSTRATION_STEPS,
  MAX_PUBLIC_RECENT_STEPS,
  MAX_STEPS,
  MAX_THUMBNAIL_BASE64_CHARS,
  TrajectoryStore,
  classifyGuestEventSource,
  formatTrajectoryJsonl,
  sanitizeFolderSnapshotRef,
  sanitizeRecordedStep,
  sanitizeThumbnailBase64,
  sanitizeTrajectoryText,
} from '../src/index.js';
import type { SharedFolderGrant } from '@batonpass/protocol';

describe('Wave 4: TrajectoryStore, privacy redaction, attribution, JSONL export & APFS snapshot protection', () => {
  it('enforces bounded ring buffers (MAX_STEPS=200, MAX_CHECKPOINTS=16, recent=24, demo=24, thumb<=64KiB)', () => {
    const store = new TrajectoryStore();
    const baseTs = 1_750_000_000_000;

    for (let i = 0; i < MAX_STEPS + 35; i += 1) {
      store.recordStep({
        timestamp: baseTs + i * 100,
        source: i % 2 === 0 ? 'human' : 'agent',
        kind: 'click',
        appName: 'Finder',
        point: { x: 100 + i, y: 200 },
        summary: `Click step ${i}`,
      });
    }

    assert.equal(store.getTotalSteps(), MAX_STEPS + 35);
    assert.equal(store.listSteps().length, MAX_STEPS);
    assert.equal(store.listSteps()[0]?.seq, 36);
    assert.equal(store.listSteps()[MAX_STEPS - 1]?.seq, MAX_STEPS + 35);

    const pub = store.getPublicSummary();
    assert.equal(pub.totalSteps, MAX_STEPS + 35);
    assert.equal(pub.recentSteps.length, MAX_PUBLIC_RECENT_STEPS);
    assert.equal(pub.recentSteps[0]?.seq, MAX_STEPS + 35 - MAX_PUBLIC_RECENT_STEPS + 1);

    const host = store.getHostTimelineState();
    assert.equal(host.recentSteps.length, MAX_STEPS);

    // Human demonstration capped at 24 most recent human steps >= sinceTimestamp
    const demo = store.buildHumanDemonstration(baseTs);
    assert.equal(demo.length, MAX_DEMONSTRATION_STEPS);
    assert.ok(demo.every((s) => s.source === 'human'));
    assert.ok(demo[0]!.seq < demo[demo.length - 1]!.seq);

    // Checkpoints bounded to MAX_CHECKPOINTS=16; oversized thumbnail rejected
    const tinyThumb = Buffer.from('fake-jpeg-bytes').toString('base64');
    const oversizedThumb = 'A'.repeat(MAX_THUMBNAIL_BASE64_CHARS + 4);
    assert.equal(sanitizeThumbnailBase64(oversizedThumb), undefined);
    assert.equal(sanitizeThumbnailBase64('not valid base64!!!'), undefined);
    assert.equal(sanitizeThumbnailBase64(`data:image/jpeg;base64,${tinyThumb}`), tinyThumb);

    for (let i = 0; i < MAX_CHECKPOINTS + 5; i += 1) {
      store.recordCheckpoint({
        timestamp: baseTs + i * 1000,
        label: `CP ${i}`,
        trigger: 'manual',
        sharedFolderSnapshots: [
          {
            grantId: 'grant-1',
            mountName: 'Workspace',
            guestPath: '/Volumes/My Shared Files/Workspace',
            snapshotId: `snap_${i}`,
            fileCount: i + 1,
            method: 'apfs_clonefile',
          },
        ],
        changedFileCount: i,
        thumbnailBase64: i === 0 ? oversizedThumb : tinyThumb,
      });
    }

    assert.equal(store.listCheckpoints().length, MAX_CHECKPOINTS);
    assert.equal(store.listCheckpoints()[0]?.label, 'CP 5');
    // Public summary omits thumbnails by default; host timeline includes them
    assert.equal(store.getPublicSummary().checkpoints[0]?.thumbnailBase64, undefined);
    assert.equal(store.getHostTimelineState().checkpoints[0]?.thumbnailBase64, tinyThumb);

    // Active snapshot IDs reflect only currently retained checkpoints (snap_5..snap_20)
    const activeByGrant = store.listActiveSnapshotIdsByGrant();
    const grantSnaps = activeByGrant.get('grant-1') ?? [];
    assert.equal(grantSnaps.length, MAX_CHECKPOINTS);
    assert.ok(!grantSnaps.includes('snap_0'));
    assert.ok(grantSnaps.includes('snap_5'));
    assert.ok(grantSnaps.includes(`snap_${MAX_CHECKPOINTS + 4}`));
  });

  it('strictly redacts host paths, tokens, secrets, typed plaintext, and password length (zero side-channel)', () => {
    const cleaned = sanitizeTrajectoryText(
      'curl -H "Authorization: Bearer secretToken123456" /Users/alice/Desktop/keys.txt sk-proj-abcd12345678 ghp_1234567890abcdef password=MySecret!123',
      400,
    );
    assert.ok(!cleaned.includes('/Users/alice'), `host path leaked: ${cleaned}`);
    assert.ok(!cleaned.includes('secretToken123456'), `Bearer token leaked: ${cleaned}`);
    assert.ok(!cleaned.includes('sk-proj-abcd12345678'), `OpenAI key leaked: ${cleaned}`);
    assert.ok(!cleaned.includes('ghp_1234567890abcdef'), `GitHub token leaked: ${cleaned}`);
    assert.ok(!cleaned.includes('MySecret!123'), `password leaked: ${cleaned}`);

    // Sensitive AXSecureTextField MUST force charCount=0 and strip windowTitle/targetLabel/hotkey
    const secureStep = sanitizeRecordedStep(
      {
        source: 'human',
        kind: 'type_summary',
        appName: 'Safari',
        windowTitle: 'Sign in — Bank Portal',
        targetRole: 'AXSecureTextField',
        targetLabel: 'Account Password',
        hotkey: 'command+v',
        charCount: 16,
        summary: 'typed Hunter2Password!',
        // Extra forbidden properties should be completely dropped
        ...({ text: 'Hunter2Password!', keyCode: 42, hostPath: '/Users/alice/secret' } as Record<
          string,
          unknown
        >),
      },
      1,
    );
    assert.equal(secureStep.privacyRedacted, true);
    assert.equal(secureStep.charCount, 0);
    assert.equal(secureStep.windowTitle, undefined);
    assert.equal(secureStep.targetLabel, undefined);
    assert.equal(secureStep.hotkey, undefined);
    assert.equal(secureStep.summary, '隐私输入已致盲');
    assert.equal((secureStep as unknown as Record<string, unknown>).text, undefined);
    assert.equal((secureStep as unknown as Record<string, unknown>).keyCode, undefined);
    assert.equal((secureStep as unknown as Record<string, unknown>).hostPath, undefined);

    // Sensitive app (1Password / 钥匙串访问) forces full privacy redaction
    const keychainStep = sanitizeRecordedStep(
      {
        source: 'human',
        kind: 'hotkey',
        appName: '钥匙串访问',
        windowTitle: 'login — Apple ID',
        hotkey: 'command+c',
        summary: 'copied secret',
      },
      2,
    );
    assert.equal(keychainStep.privacyRedacted, true);
    assert.equal(keychainStep.hotkey, undefined);
    assert.equal(keychainStep.windowTitle, undefined);
    assert.equal(keychainStep.summary, '隐私操作已致盲');

    // Non-redacted type_summary never carries plaintext fields and preserves charCount
    const plainTyping = sanitizeRecordedStep(
      {
        source: 'human',
        kind: 'type_summary',
        appName: 'Notes',
        charCount: 14,
        ...({ text: 'raw typed text should vanish' } as Record<string, unknown>),
      },
      3,
    );
    assert.equal(plainTyping.privacyRedacted, undefined);
    assert.equal(plainTyping.charCount, 14);
    assert.equal((plainTyping as unknown as Record<string, unknown>).text, undefined);
    assert.match(plainTyping.summary, /输入 14 个字符/);

    // Folder snapshot ref strips hostPath & sanitizes /Users/ guestPath
    const snapRef = sanitizeFolderSnapshotRef({
      grantId: 'g1',
      mountName: 'ProjectA',
      guestPath: '/Users/alice/ProjectA',
      snapshotId: 'snap_1',
      fileCount: 12,
      method: 'apfs_clonefile',
      ...({ hostPath: '/Users/alice/ProjectA' } as Record<string, unknown>),
    });
    assert.ok(snapRef);
    assert.equal(snapRef.guestPath, '/Volumes/My Shared Files/ProjectA');
    assert.equal((snapRef as unknown as Record<string, unknown>).hostPath, undefined);

    // Privacy-redacted checkpoint omits thumbnailBase64
    const store = new TrajectoryStore();
    const cp = store.recordCheckpoint({
      label: 'Keychain step /Users/alice/Desktop',
      trigger: 'manual',
      privacyRedacted: true,
      thumbnailBase64: Buffer.from('secret-screen').toString('base64'),
    });
    assert.equal(cp.thumbnailBase64, undefined);
    assert.ok(!cp.label.includes('/Users/alice'));
  });

  it('classifies human demonstration, BatonPass self-echo dedup, and black-box external_cua accurately', () => {
    const t = 1_750_000_100_000;

    // 1. Human state or handoffDrain -> human
    assert.equal(
      classifyGuestEventSource(
        { kind: 'click', timestamp: t, point: { x: 200, y: 300 } },
        { floorState: 'Human' },
      ),
      'human',
    );
    assert.equal(
      classifyGuestEventSource(
        { kind: 'click', timestamp: t, point: { x: 200, y: 300 } },
        { floorState: 'Agent', handoffDrain: true },
      ),
      'human',
    );

    // 2. Agent state matching recent vm.act within +-400ms & 28pt -> dedup_agent
    const recentAgentActions = [
      { kind: 'click', timestamp: t, point: { x: 400, y: 260 } },
      { kind: 'type', timestamp: t + 1000 },
      { kind: 'hotkey', timestamp: t + 2000, hotkey: 'command+s' },
    ];
    assert.equal(
      classifyGuestEventSource(
        { kind: 'click', timestamp: t + 120, point: { x: 405, y: 263 } },
        { floorState: 'Agent', recentAgentActions },
      ),
      'dedup_agent',
    );
    assert.equal(
      classifyGuestEventSource(
        { kind: 'type_summary', timestamp: t + 1800, charCount: 12 },
        { floorState: 'Agent', recentAgentActions },
      ),
      'dedup_agent',
    );
    assert.equal(
      classifyGuestEventSource(
        { kind: 'hotkey', timestamp: t + 2100, hotkey: 'Cmd+S' },
        { floorState: 'Agent', recentAgentActions },
      ),
      'dedup_agent',
    );

    // 3. Agent state NOT matching BatonPass recent actions -> external_cua (e.g., Skydive)
    assert.equal(
      classifyGuestEventSource(
        { kind: 'click', timestamp: t + 120, point: { x: 920, y: 640 } },
        { floorState: 'Agent', recentAgentActions },
      ),
      'external_cua',
    );
    assert.equal(
      classifyGuestEventSource(
        { kind: 'click', timestamp: t + 2500, point: { x: 400, y: 260 } },
        { floorState: 'Agent', recentAgentActions },
      ),
      'external_cua',
    );

    // P0-5: default TrajectoryStore starts with passive recording OFF (opt-in only)
    const defaultStore = new TrajectoryStore();
    assert.equal(defaultStore.isRecordingEnabled(), false);
    assert.equal(defaultStore.getRecordingStatus(), 'off');
    assert.equal(defaultStore.getWorkspaceRevision(), 0);
    assert.equal(defaultStore.isRecoveryRequired(), false);
    const ignoredWhenOff = defaultStore.recordGuestEvents(
      [{ kind: 'click', timestamp: t + 150, point: { x: 900, y: 500 }, appName: 'Safari' }],
      { floorState: 'Agent', recentAgentActions },
    );
    assert.equal(ignoredWhenOff.length, 0);

    // Honest 4-state recordingStatus: only 'on' permits passive ingestion; 'pending_stop' & 'unknown' stop ingestion immediately
    defaultStore.setRecordingStatus('on');
    assert.equal(defaultStore.isRecordingEnabled(), true);
    defaultStore.setRecordingStatus('pending_stop');
    assert.equal(defaultStore.isRecordingEnabled(), false);
    assert.equal(defaultStore.getPublicSummary().recordingStatus, 'pending_stop');
    defaultStore.setRecordingStatus('unknown');
    assert.equal(defaultStore.isRecordingEnabled(), false);
    assert.equal(defaultStore.getHostTimelineState().recordingStatus, 'unknown');

    // Integration via store.recordGuestEvents (explicit opt-in)
    const store = new TrajectoryStore({ recordingEnabled: true });
    assert.equal(store.getRecordingStatus(), 'on');
    const added = store.recordGuestEvents(
      [
        { kind: 'click', timestamp: t + 100, point: { x: 402, y: 259 }, appName: 'Safari' }, // dedup
        {
          kind: 'click',
          timestamp: t + 150,
          point: { x: 900, y: 500 },
          appName: 'Safari',
          targetLabel: 'Export CSV',
        }, // external_cua
      ],
      { floorState: 'Agent', recentAgentActions },
    );
    assert.equal(added.length, 1);
    assert.equal(added[0]?.source, 'external_cua');
    assert.equal(added[0]?.targetLabel, 'Export CSV');

    // Recording disabled pauses passive capture unless force=true
    store.setRecordingEnabled(false);
    const paused = store.recordGuestEvents(
      [{ kind: 'click', timestamp: t + 500, point: { x: 100, y: 100 } }],
      { floorState: 'Agent' },
    );
    assert.equal(paused.length, 0);
  });

  it('manages pending rewind lifecycle and exports sanitized JSONL without hostPath or secrets', () => {
    const store = new TrajectoryStore();
    store.recordStep({
      timestamp: 1000,
      source: 'agent',
      kind: 'exec',
      commandPreview: 'curl -H "Bearer tok_secret_999" https://api.example.com /Users/alice/work',
      summary: 'Ran command on /Users/alice/work with ghp_secret1234567890',
    });
    const cp = store.recordCheckpoint({
      timestamp: 1500,
      label: 'Before refactor',
      trigger: 'handoff',
      sharedFolderSnapshots: [
        {
          grantId: 'g-work',
          mountName: 'Work',
          guestPath: '/Volumes/My Shared Files/Work',
          snapshotId: 'snap_100',
          fileCount: 5,
          method: 'apfs_clonefile',
        },
      ],
      thumbnailBase64: Buffer.from('thumb-data').toString('base64'),
    });

    const rewind = store.setPendingRewind({
      targetCheckpointId: cp.checkpointId,
      targetSeq: cp.seq,
      targetLabel: cp.label,
      restoredMountNames: ['Work'],
      instruction: '改用 pandas 重写而不是修改 /Users/alice/script.py',
    });
    assert.equal(rewind.status, 'pending');
    assert.equal(rewind.workspaceRevision, 1);
    assert.equal(store.getWorkspaceRevision(), 1);
    assert.equal(store.getPublicSummary().workspaceRevision, 1);
    assert.equal(store.getPublicSummary().recoveryRequired, false);
    store.setRecoveryRequired(true);
    assert.equal(store.getPublicSummary().recoveryRequired, true);
    assert.equal(store.getHostTimelineState().recoveryRequired, true);
    store.setRecoveryRequired(false);
    assert.ok(!rewind.instruction?.includes('/Users/alice'));
    assert.equal(store.getPendingRewind()?.rewindId, rewind.rewindId);

    // Wrong rewindId fails closed
    const badAck = store.acknowledgeRewind('rwd_wrong');
    assert.equal(badAck.acknowledged, false);
    assert.equal(store.getPendingRewind()?.rewindId, rewind.rewindId);

    // Matching rewindId acknowledges & clears pendingRewind
    const okAck = store.acknowledgeRewind(rewind.rewindId);
    assert.equal(okAck.acknowledged, true);
    assert.equal(okAck.directive?.status, 'acknowledged');
    assert.equal(store.getPendingRewind(), null);

    // Exported JSONL omits thumbnails by default and contains zero host paths or secrets
    const jsonl = formatTrajectoryJsonl(store.listSteps(), store.listCheckpoints());
    const lines = jsonl.trim().split('\n');
    assert.equal(lines.length, 3); // exec step + checkpoint + rewind step
    assert.ok(!jsonl.includes('/Users/alice'));
    assert.ok(!jsonl.includes('tok_secret_999'));
    assert.ok(!jsonl.includes('ghp_secret1234567890'));
    assert.ok(!jsonl.includes('thumbnailBase64'));
    for (const line of lines) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      assert.ok(parsed.recordType === 'step' || parsed.recordType === 'checkpoint');
      assert.equal(parsed.hostPath, undefined);
    }
  });

  it('protects all active timeline checkpoints during APFS createSnapshot and restoreSnapshot beyond N=5', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(process.cwd(), '.bp-w4-apfs-protect-'));
    try {
      const workDir = path.join(tmpRoot, 'workspace');
      const snapsDir = path.join(tmpRoot, 'snapshots');
      fs.mkdirSync(workDir, { recursive: true });
      fs.mkdirSync(path.join(workDir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(workDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');

      const tm = new ApfsFolderTimeMachine({
        snapshotsDir: snapsDir,
        maxSnapshotsPerGrant: 5,
        cloneBinaryPath: '/nonexistent/force-copy-fallback',
      });
      const grant: SharedFolderGrant = {
        id: 'grant-w4',
        hostPath: workDir,
        mountName: 'Workspace',
        mode: 'rw',
        enabled: true,
        createdAt: Date.now(),
      };
      const store = new TrajectoryStore();

      // Create 7 timeline checkpoints (> N=5) while passing protectedSnapshotIds
      const createdIds: string[] = [];
      for (let i = 0; i < 7; i += 1) {
        fs.writeFileSync(path.join(workDir, 'doc.txt'), `version-${i}\n`, 'utf8');
        const protectedIds = store.listActiveSnapshotIdsByGrant().get(grant.id) ?? [];
        const snap = await tm.createSnapshot(grant, `cp-${i}`, { protectedSnapshotIds: protectedIds });
        createdIds.push(snap.snapshotId);
        const cp = store.recordCheckpoint({
          label: `Checkpoint ${i}`,
          trigger: i === 0 ? 'baseline' : 'file_change',
          sharedFolderSnapshots: [
            {
              grantId: grant.id,
              mountName: grant.mountName,
              guestPath: '/Volumes/My Shared Files/Workspace',
              snapshotId: snap.snapshotId,
              fileCount: snap.fileCount,
              method: snap.method,
            },
          ],
        });
        assert.equal(cp.trigger, i === 0 ? 'baseline' : 'file_change');
      }

      // All 7 active checkpoints MUST survive N=5 pruning
      const beforeRestoreIds = new Set(tm.listSnapshots(grant.id).map((s) => s.snapshotId));
      for (const id of createdIds) {
        assert.ok(beforeRestoreIds.has(id), `Expected timeline snapshot ${id} to survive createSnapshot pruning`);
      }

      // Rewind to Checkpoint 2 while protecting all active timeline checkpoints (and verify .git untouched)
      fs.writeFileSync(path.join(workDir, '.git', 'HEAD'), 'ref: refs/heads/feature-keep-me\n', 'utf8');
      const allProtected = store.listActiveSnapshotIdsByGrant().get(grant.id) ?? [];
      await tm.restoreSnapshot(grant, createdIds[2]!, { protectedSnapshotIds: allProtected });

      assert.equal(fs.readFileSync(path.join(workDir, 'doc.txt'), 'utf8'), 'version-2\n');
      assert.equal(
        fs.readFileSync(path.join(workDir, '.git', 'HEAD'), 'utf8'),
        'ref: refs/heads/feature-keep-me\n',
      );

      // Every sibling timeline checkpoint (0..6) MUST STILL survive restoreSnapshot's pre-restore backup pruning!
      const afterRestoreIds = new Set(tm.listSnapshots(grant.id).map((s) => s.snapshotId));
      for (const id of createdIds) {
        assert.ok(afterRestoreIds.has(id), `Expected sibling timeline snapshot ${id} to survive restoreSnapshot`);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
