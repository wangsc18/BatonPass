import os from 'node:os';
import path from 'node:path';
import type {
  HostVolumeInfo,
  VmAutoPlan,
  VmHostProfile,
  VmRestoreImageInfo,
} from '@batonpass/protocol';

export const DEFAULT_VM_STORAGE_ROOT = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'BatonPass',
  'vms',
);

const GIB = 1024 ** 3;
const LOW_DISK_WARNING_BYTES = 45 * GIB;
const HARD_MIN_FREE_DISK_BYTES = 28 * GIB;
const SPACIOUS_DISK_BYTES = 100 * GIB;

export interface ComputeVmAutoPlanOptions {
  restoreImage?: VmRestoreImageInfo | null;
  preferredStorageDir?: string;
  homeDir?: string;
}

function formatGiB(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GB`;
}

function parseMajorOsVersion(osVersion: string): number {
  const m = /^(\d+)/.exec((osVersion ?? '').trim());
  return m ? Number(m[1]) : 0;
}

function findMatchingVolume(
  targetPath: string,
  volumes: readonly HostVolumeInfo[],
): HostVolumeInfo | null {
  const normTarget = path.resolve(targetPath).replace(/\/+$/, '') || '/';
  let best: HostVolumeInfo | null = null;
  for (const vol of volumes) {
    const normVol = path.resolve(vol.path).replace(/\/+$/, '') || '/';
    const matches =
      normVol === '/'
        ? true
        : normTarget === normVol || normTarget.startsWith(`${normVol}/`);
    if (!matches) continue;
    if (!best || normVol.length > best.path.length) {
      best = vol;
    }
  }
  return best;
}

/**
 * Pure, hardware-adaptive VM resource & storage planner for any Apple Silicon Mac.
 * Never hardcodes machine-specific values; adapts CPU, RAM, sparse disk size, and
 * internal vs external APFS SSD storage recommendations from live `VmHostProfile`
 * and Apple's `VZMacOSRestoreImage` minimum requirements.
 */
export function computeVmAutoPlan(
  profile: VmHostProfile,
  opts: ComputeVmAutoPlanOptions = {},
): VmAutoPlan {
  const warnings: string[] = [];
  let recommended = true;

  // 1. Platform & Virtualization support checks
  if (profile.arch !== 'arm64') {
    warnings.push(
      `当前架构为 "${profile.arch}"，隔离 macOS 虚拟机仅支持 Apple Silicon (arm64) 设备。`,
    );
    recommended = false;
  }
  if (!profile.virtualizationSupported) {
    warnings.push('当前系统不支持 Apple Virtualization.framework，无法启动隔离 macOS。');
    recommended = false;
  }
  const majorOs = parseMajorOsVersion(profile.osVersion);
  if (majorOs > 0 && majorOs < 13) {
    warnings.push(`当前 macOS ${profile.osVersion} 过低，隔离 macOS 至少需要 macOS 13.0+。`);
    recommended = false;
  } else if (majorOs === 13) {
    warnings.push('当前 macOS 13 支持启动与冻结，但「挂起省内存（秒恢复）」需要 macOS 14.0+。');
  }
  if (!profile.swiftAvailable) {
    warnings.push('未检测到 swiftc（如需本地编译 batonpass-vmhost，请先运行 xcode-select --install）。');
  }

  // 2. CPU core sizing (leave ample headroom for host macOS + Electron + Agent)
  const minCpu = Math.max(2, opts.restoreImage?.minimumSupportedCPUCount ?? 2);
  let cpuCount: number;
  if (profile.cpuCores <= 4) {
    cpuCount = Math.max(2, Math.min(profile.cpuCores, minCpu));
  } else if (profile.cpuCores <= 12) {
    cpuCount = Math.max(minCpu, 4);
  } else {
    cpuCount = Math.max(minCpu, Math.min(6, Math.floor(profile.cpuCores / 2)));
  }
  if (profile.cpuCores < minCpu) {
    cpuCount = Math.max(1, profile.cpuCores);
    warnings.push(
      `宿主机仅 ${profile.cpuCores} 核 CPU，低于 Apple 镜像最低要求 (${minCpu} 核)。`,
    );
    recommended = false;
  } else {
    cpuCount = Math.min(cpuCount, profile.cpuCores);
  }

  // 3. Physical memory sizing across 8 / 16 / 24 / 32 / 48+ GB Macs
  const minMem = Math.max(4 * GIB, opts.restoreImage?.minimumSupportedMemorySize ?? 4 * GIB);
  const hostRamGiB = profile.memoryBytes / GIB;
  let targetMemBytes: number;
  if (hostRamGiB <= 9) {
    targetMemBytes = 4 * GIB;
    warnings.push(
      `宿主机物理内存约 ${formatGiB(profile.memoryBytes)}，已自动收敛虚拟机内存至 4 GB；建议关闭闲置大型应用并在不用时点击「挂起省内存」。`,
    );
  } else if (hostRamGiB <= 18) {
    targetMemBytes = 6 * GIB;
  } else if (hostRamGiB <= 26) {
    targetMemBytes = 8 * GIB;
  } else if (hostRamGiB <= 36) {
    targetMemBytes = 10 * GIB;
  } else {
    targetMemBytes = 16 * GIB;
  }

  let memoryBytes = Math.max(targetMemBytes, minMem);
  // Keep at least ~2 GiB for host OS unless host RAM is already below minMem
  const maxSafeMem = Math.max(minMem, Math.floor((profile.memoryBytes - 2 * GIB) / GIB) * GIB);
  if (memoryBytes > maxSafeMem) {
    memoryBytes = maxSafeMem;
  }
  if (profile.memoryBytes < minMem + GIB) {
    warnings.push(
      `宿主机内存 ${formatGiB(profile.memoryBytes)} 接近或低于镜像最低内存要求 (${formatGiB(minMem)})。`,
    );
    recommended = false;
  }

  // 4. Storage location & sparse disk sizing (internal disk vs external APFS SSD)
  const defaultStorageRoot = opts.homeDir
    ? path.join(opts.homeDir, 'Library', 'Application Support', 'BatonPass', 'vms')
    : DEFAULT_VM_STORAGE_ROOT;
  let storageDir = opts.preferredStorageDir
    ? path.resolve(opts.preferredStorageDir)
    : defaultStorageRoot;

  const externalApfsVolumes = profile.volumes
    .filter((v) => v.isExternal && v.isApfs)
    .sort((a, b) => b.freeBytes - a.freeBytes);

  let targetFreeBytes = profile.freeDiskBytes;
  if (opts.preferredStorageDir) {
    const matched = findMatchingVolume(storageDir, profile.volumes);
    if (matched) {
      targetFreeBytes = matched.freeBytes;
      if (!matched.isApfs) {
        warnings.push(
          `所选存储卷 "${matched.name}" 不是 APFS 格式，将无法享受稀疏磁盘空间节省与 APFS 瞬时克隆，强烈建议改用 APFS 卷。`,
        );
      }
    }
  } else {
    const internalVol = findMatchingVolume(defaultStorageRoot, profile.volumes);
    const internalFree = internalVol ? internalVol.freeBytes : profile.freeDiskBytes;
    targetFreeBytes = internalFree;

    if (internalFree < LOW_DISK_WARNING_BYTES) {
      const bestExt = externalApfsVolumes[0];
      if (bestExt && bestExt.freeBytes >= LOW_DISK_WARNING_BYTES) {
        if (internalFree < HARD_MIN_FREE_DISK_BYTES) {
          storageDir = path.join(bestExt.path, 'BatonPass', 'vms');
          targetFreeBytes = bestExt.freeBytes;
          warnings.push(
            `本机内置磁盘剩余仅 ${formatGiB(internalFree)}（不足 28 GB 安装需求），已自动切换推荐存储至外置 APFS 硬盘 "${bestExt.name}"（可用 ${formatGiB(bestExt.freeBytes)}）。`,
          );
        } else {
          warnings.push(
            `本机内置磁盘剩余 ${formatGiB(internalFree)}（低于 45 GB 建议值），安装期间需临时占用 ~15 GB 下载 IPSW（安装后自动删除）。检测到可用外置 APFS 硬盘 "${bestExt.name}"（可用 ${formatGiB(bestExt.freeBytes)}，路径 ${bestExt.path}），建议改存外置盘。`,
          );
        }
      } else if (bestExt) {
        warnings.push(
          `本机内置磁盘剩余 ${formatGiB(internalFree)}（低于 45 GB 建议值）；外置 APFS 硬盘 "${bestExt.name}" 剩余 ${formatGiB(bestExt.freeBytes)} 亦偏紧。`,
        );
      } else {
        warnings.push(
          `本机内置磁盘剩余 ${formatGiB(internalFree)}（低于 45 GB 建议值），安装期间需临时下载 ~15 GB 官方 IPSW（安装完成后自动清理），建议先清理空间或接入外置 APFS SSD。`,
        );
      }
    }
  }

  if (targetFreeBytes < HARD_MIN_FREE_DISK_BYTES) {
    warnings.push(
      `目标存储位置可用空间仅 ${formatGiB(targetFreeBytes)}，不足完成 macOS IPSW 下载与安装所需的最低 28 GB。`,
    );
    recommended = false;
  } else if (opts.preferredStorageDir && targetFreeBytes < LOW_DISK_WARNING_BYTES) {
    warnings.push(
      `所选存储位置可用空间 ${formatGiB(targetFreeBytes)}（低于 45 GB 建议值），请预留足够临时空间。`,
    );
  }

  // Sparse disk provisioned size: 48 GiB on tighter drives, 64 GiB on spacious drives
  const diskSizeBytes = targetFreeBytes >= SPACIOUS_DISK_BYTES ? 64 * GIB : 48 * GIB;

  return {
    cpuCount,
    memoryBytes,
    diskSizeBytes,
    storageDir,
    warnings,
    recommended,
  };
}
