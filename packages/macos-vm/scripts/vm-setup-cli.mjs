#!/usr/bin/env node
/**
 * One-click collaborator CLI deployment entry for isolated macOS VM (`@batonpass/macos-vm`).
 *
 * - Runs `batonpass-vmhost preflight [--fetch-restore-info]` to auto-detect Apple Silicon hardware,
 *   macOS version, APFS volumes (internal + external SSDs), and Apple's matching official IPSW.
 * - Calls `@batonpass/core`'s `computeVmAutoPlan` to compute optimal CPU / RAM / sparse disk / storage dir.
 * - Dry-runs by default (NEVER downloads ~15 GB IPSW unless `--yes` is explicitly passed!).
 *
 * Usage:
 *   node packages/macos-vm/scripts/vm-setup-cli.mjs [--storage-dir <dir>] [--vm-dir <dir>] [--ipsw <path>] [--no-fetch] [--json] [--yes]
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeVmAutoPlan } from '@batonpass/core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');
const vmhostBin = path.join(pkgRoot, 'bin', 'batonpass-vmhost');

function formatGiB(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 GB';
  return `${(bytes / (1024 ** 3)).toFixed(1)} GB`;
}

function parseCli(argv) {
  let yes = false;
  let fetchRestore = true;
  let jsonOut = false;
  let preferredStorageDir;
  let explicitVmDir;
  let localIpsw;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--yes' || a === '-y') yes = true;
    else if (a === '--no-fetch') fetchRestore = false;
    else if (a === '--json') jsonOut = true;
    else if (a === '--storage-dir' && argv[i + 1]) preferredStorageDir = path.resolve(argv[++i]);
    else if (a.startsWith('--storage-dir=')) preferredStorageDir = path.resolve(a.slice('--storage-dir='.length));
    else if (a === '--vm-dir' && argv[i + 1]) explicitVmDir = path.resolve(argv[++i]);
    else if (a.startsWith('--vm-dir=')) explicitVmDir = path.resolve(a.slice('--vm-dir='.length));
    else if (a === '--ipsw' && argv[i + 1]) localIpsw = path.resolve(argv[++i]);
    else if (a.startsWith('--ipsw=')) localIpsw = path.resolve(a.slice('--ipsw='.length));
    else if (a === '--help' || a === '-h') {
      console.log(
        [
          'Usage: npm run vm:setup -- [options]',
          'Options:',
          '  --yes, -y              Actually download IPSW and install the isolated macOS VM',
          '  --storage-dir <dir>    Override VM storage root directory (e.g. external APFS SSD)',
          '  --vm-dir <dir>         Override exact VM bundle directory',
          '  --ipsw <path>          Use a pre-downloaded local .ipsw file (skips network download)',
          '  --no-fetch             Skip Apple restore-image online lookup during preflight',
          '  --json                 Emit machine-readable plan JSON',
        ].join('\n'),
      );
      process.exit(0);
    }
  }
  return { yes, fetchRestore, jsonOut, preferredStorageDir, explicitVmDir, localIpsw };
}

async function runInstall(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(vmhostBin, ['install', ...args], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let buf = '';
    let installedPayload = null;
    let lastError = null;

    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.event === 'progress') {
            const pct = typeof ev.fraction === 'number' ? `${Math.round(ev.fraction * 100)}%` : '';
            process.stdout.write(`\r[${ev.phase}] ${pct} ${ev.message ?? ''}    `);
          } else if (ev.event === 'installed') {
            installedPayload = ev;
            process.stdout.write('\n');
          } else if (ev.event === 'error') {
            lastError = ev.message || ev.error || 'Unknown installer error';
            process.stdout.write('\n');
          }
        } catch {
          console.log(line);
        }
      }
    });

    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0 && installedPayload) {
        resolve(installedPayload);
      } else {
        reject(new Error(lastError || `batonpass-vmhost install exited with code ${code}`));
      }
    });
  });
}

async function main() {
  const cli = parseCli(process.argv.slice(2));
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw new Error(`Isolated macOS VM requires macOS on Apple Silicon (detected ${process.platform}/${process.arch}).`);
  }
  if (!fs.existsSync(vmhostBin)) {
    throw new Error(
      `Compiled binary not found at "${vmhostBin}". Build it first with:\n  npm run build -w @batonpass/macos-vm`,
    );
  }

  const preflightArgs = ['preflight'];
  if (cli.fetchRestore && !cli.localIpsw) {
    preflightArgs.push('--fetch-restore-info');
  }

  const rawOut = execFileSync(vmhostBin, preflightArgs, { encoding: 'utf8' }).trim();
  const preflight = JSON.parse(rawOut);
  const profile = preflight.profile;
  const restoreImage = preflight.restoreImage ?? null;

  const plan = computeVmAutoPlan(profile, {
    restoreImage,
    ...(cli.preferredStorageDir ? { preferredStorageDir: cli.preferredStorageDir } : {}),
  });

  const vmDir = cli.explicitVmDir ?? path.join(plan.storageDir, 'default-macos');
  const memoryMb = Math.round(plan.memoryBytes / (1024 * 1024));
  const diskGb = Math.round(plan.diskSizeBytes / (1024 ** 3));

  if (cli.jsonOut && !cli.yes) {
    console.log(JSON.stringify({ preflight, plan, vmDir }, null, 2));
    return;
  }

  console.log('\n======================================================================');
  console.log('  ⬡  BatonPass 隔离 macOS 座席 — 本机硬件自动探测与部署规划');
  console.log('======================================================================');
  console.log(`  本机硬件:   ${profile.arch} · macOS ${profile.osVersion} · ${profile.cpuCores} 核 · ${formatGiB(profile.memoryBytes)} 内存`);
  console.log(`  系统盘余量: ${formatGiB(profile.freeDiskBytes)} · Virtualization=${profile.virtualizationSupported ? '支持' : '不支持'}`);
  if (Array.isArray(profile.volumes) && profile.volumes.length > 0) {
    console.log('  可用磁盘卷:');
    for (const v of profile.volumes) {
      const tag = v.isExternal ? '外置' : '内置';
      const fsTag = v.isApfs ? 'APFS' : '非APFS';
      console.log(`    - ${v.name} (${v.path}) [${tag}/${fsTag}] 可用 ${formatGiB(v.freeBytes)}`);
    }
  }
  if (restoreImage) {
    console.log(`  官方镜像:   macOS ${restoreImage.operatingSystemVersion} (${restoreImage.buildVersion})`);
    console.log(`  最低要求:   ${restoreImage.minimumSupportedCPUCount} CPU · ${formatGiB(restoreImage.minimumSupportedMemorySize)} 内存`);
  } else if (preflight.error) {
    console.log(`  镜像探测:   ⚠️  ${preflight.error}`);
  }
  console.log('----------------------------------------------------------------------');
  console.log(`  自动适配方案: ${plan.cpuCount} vCPU · ${formatGiB(plan.memoryBytes)} 内存 · ${diskGb} GB 稀疏盘 (初始占 0 B)`);
  console.log(`  目标 VM 目录: ${vmDir}`);
  console.log(`  方案就绪状态: ${plan.recommended ? '✅ 推荐安装' : '⚠️  存在告警（见下方）'}`);
  for (const w of plan.warnings) {
    console.log(`    ⚠️  ${w}`);
  }
  console.log('======================================================================\n');

  if (!cli.yes) {
    console.log('当前为预检模式（未下载 15 GB IPSW 镜像）。确认部署请附加 --yes：');
    console.log(`  npm run vm:setup -w @batonpass/macos-vm -- --yes${cli.preferredStorageDir ? ` --storage-dir "${cli.preferredStorageDir}"` : ''}\n`);
    return;
  }

  const installArgs = [
    '--vm-dir', vmDir,
    '--cpu', String(plan.cpuCount),
    '--memory-mb', String(memoryMb),
    '--disk-gb', String(diskGb),
  ];
  if (cli.localIpsw) {
    installArgs.push('--ipsw', cli.localIpsw);
  }

  const installed = await runInstall(installArgs);
  console.log('\n✅ 隔离 macOS 座席部署完成（临时 IPSW 已自动清理）：');
  console.log(JSON.stringify(installed, null, 2));
}

main().catch((err) => {
  console.error('[vm:setup] fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
