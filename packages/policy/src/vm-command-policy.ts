import type {
  VmCommandRiskAssessment,
  VmCommandRiskDecision,
  VmCommandRiskLevel,
} from '@batonpass/protocol';

const DECISION_RANK: Record<VmCommandRiskDecision, number> = {
  ALLOW: 0,
  HOLD: 1,
  DENY: 2,
};

const RISK_RANK: Record<VmCommandRiskLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

const SHARED_FOLDER_ROOT = '/Volumes/My Shared Files';
const SHARED_FOLDER_ROOT_LOWER = SHARED_FOLDER_ROOT.toLowerCase();

const MAX_COMMAND_LENGTH = 8192;
const MAX_RECURSION_DEPTH = 6;

interface Redirection {
  op: string;
  target: string;
}

interface ParsedSegment {
  raw: string;
  words: string[];
  rawWords: string[];
  redirections: Redirection[];
  pipeFromPrev: boolean;
  pipeToNext: boolean;
}

interface ExtractedCommandSet {
  segments: ParsedSegment[];
  subshells: string[];
  unbalancedOrMalformed: boolean;
}

function pickHigher(
  a: VmCommandRiskAssessment,
  b: VmCommandRiskAssessment,
): VmCommandRiskAssessment {
  const dDiff = DECISION_RANK[b.decision] - DECISION_RANK[a.decision];
  if (dDiff !== 0) return dDiff > 0 ? b : a;
  const rDiff = RISK_RANK[b.riskLevel] - RISK_RANK[a.riskLevel];
  return rDiff > 0 ? b : a;
}

function makeAssessment(
  decision: VmCommandRiskDecision,
  riskLevel: VmCommandRiskLevel,
  ruleId: string,
  reason: string,
): VmCommandRiskAssessment {
  return { decision, riskLevel, ruleId, reason };
}

function stripLineContinuations(input: string): string {
  let out = '';
  let inSingle = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (ch === "'" && (i === 0 || input[i - 1] !== '\\')) {
      inSingle = !inSingle;
      out += ch;
      continue;
    }
    if (!inSingle && ch === '\\') {
      if (input[i + 1] === '\n') {
        i += 1;
        continue;
      }
      if (input[i + 1] === '\r' && input[i + 2] === '\n') {
        i += 2;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function parseShellCommand(rawCommand: string): ExtractedCommandSet {
  const text = stripLineContinuations(rawCommand);
  const subshells: string[] = [];
  let unbalancedOrMalformed = false;

  // Step 1: Split into segments separated by unquoted ;, \n, &&, ||, |, &
  interface RawSeg {
    text: string;
    pipeFromPrev: boolean;
    pipeToNext: boolean;
  }
  const rawSegs: RawSeg[] = [];
  let cur = '';
  let pipeFromPrev = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  const flushSeg = (pipeToNext: boolean) => {
    const trimmed = cur.trim();
    if (trimmed.length > 0) {
      rawSegs.push({ text: trimmed, pipeFromPrev, pipeToNext });
    }
    cur = '';
    pipeFromPrev = pipeToNext;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1] ?? '';

    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }

    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      continue;
    }

    if (ch === '\\') {
      cur += ch;
      escaped = true;
      continue;
    }

    if (ch === '"') {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }

    // Extract $(...) and <(...) / >(...) outside single quotes
    if ((ch === '$' || (!inDouble && (ch === '<' || ch === '>'))) && next === '(') {
      // Skip $(( arithmetic ))
      if (ch === '$' && text[i + 2] === '(') {
        cur += '$((';
        i += 2;
        continue;
      }
      const start = i + 2;
      let depth = 1;
      let j = start;
      let subSingle = false;
      let subDouble = false;
      let subEsc = false;
      while (j < text.length && depth > 0) {
        const c = text[j]!;
        if (subEsc) {
          subEsc = false;
        } else if (subSingle) {
          if (c === "'") subSingle = false;
        } else if (c === '\\') {
          subEsc = true;
        } else if (c === "'" && !subDouble) {
          subSingle = true;
        } else if (c === '"') {
          subDouble = !subDouble;
        } else if (!subDouble) {
          if (c === '(') depth += 1;
          else if (c === ')') depth -= 1;
        }
        j += 1;
      }
      if (depth !== 0) {
        unbalancedOrMalformed = true;
        cur += text.slice(i);
        break;
      }
      const inner = text.slice(start, j - 1).trim();
      if (inner.length > 0) subshells.push(inner);
      cur += text.slice(i, j);
      i = j - 1;
      continue;
    }

    // Extract backtick `...` outside single quotes
    if (ch === '`') {
      const start = i + 1;
      let j = start;
      let btEsc = false;
      while (j < text.length) {
        const c = text[j]!;
        if (btEsc) {
          btEsc = false;
        } else if (c === '\\') {
          btEsc = true;
        } else if (c === '`') {
          break;
        }
        j += 1;
      }
      if (j >= text.length) {
        unbalancedOrMalformed = true;
        cur += text.slice(i);
        break;
      }
      const inner = text.slice(start, j).trim();
      if (inner.length > 0) subshells.push(inner);
      cur += text.slice(i, j + 1);
      i = j;
      continue;
    }

    if (inDouble) {
      cur += ch;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      cur += ch;
      continue;
    }

    // Comment starts at unquoted `#` preceded by start/whitespace
    if (ch === '#' && (cur.length === 0 || /\s$/.test(cur))) {
      while (i < text.length && text[i] !== '\n') i += 1;
      flushSeg(false);
      continue;
    }

    if (ch === '\n' || ch === ';') {
      flushSeg(false);
      continue;
    }
    if (ch === '|' && next === '|') {
      flushSeg(false);
      i += 1;
      continue;
    }
    if (ch === '&' && next === '&') {
      flushSeg(false);
      i += 1;
      continue;
    }
    if (ch === '|') {
      if (next === '&') i += 1;
      flushSeg(true);
      continue;
    }
    if (ch === '&' && next !== '>') {
      // Distinguish `2>&1` or `&>` (redirection) from background `&`
      const prev = cur.length > 0 ? cur[cur.length - 1] : '';
      if (prev !== '>' && prev !== '<') {
        flushSeg(false);
        continue;
      }
    }

    cur += ch;
  }

  if (inSingle || inDouble) {
    unbalancedOrMalformed = true;
  }
  flushSeg(false);

  const segments = rawSegs.map((s) => tokenizeSegment(s.text, s.pipeFromPrev, s.pipeToNext));
  return { segments, subshells, unbalancedOrMalformed };
}

function unquoteShellWord(raw: string): string {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else out += ch;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = true;
      continue;
    }
    out += ch;
  }
  return out;
}

function tokenizeSegment(
  segText: string,
  pipeFromPrev: boolean,
  pipeToNext: boolean,
): ParsedSegment {
  const rawTokens: string[] = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let parenDepth = 0;

  const pushCur = () => {
    if (cur.length > 0) {
      rawTokens.push(cur);
      cur = '';
    }
  };

  for (let i = 0; i < segText.length; i += 1) {
    const ch = segText[i]!;
    const next = segText[i + 1] ?? '';

    if (escaped) {
      cur += '\\' + ch;
      escaped = false;
      continue;
    }
    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = true;
      cur += ch;
      continue;
    }
    if (!inDouble && (ch === '$' || ch === '<' || ch === '>') && next === '(') {
      parenDepth += 1;
      cur += ch + next;
      i += 1;
      continue;
    }
    if (parenDepth > 0) {
      if (!inDouble && ch === '(') parenDepth += 1;
      else if (!inDouble && ch === ')') parenDepth -= 1;
      cur += ch;
      continue;
    }
    if (inDouble) {
      cur += ch;
      continue;
    }

    if (/\s/.test(ch)) {
      pushCur();
      continue;
    }

    // Separate redirection operators cleanly: &>>, &>, >>, >|, <>, 1>>, 2>, >, etc.
    if (ch === '>' || (ch === '&' && next === '>') || (ch === '<' && next === '>')) {
      // Check if cur is purely a single fd digit like `1` or `2`
      let prefix = '';
      if (/^[0-9]$/.test(cur)) {
        prefix = cur;
        cur = '';
      } else {
        pushCur();
      }
      let op = prefix + ch;
      if (ch === '&' && next === '>') {
        op = '&>';
        i += 1;
        if (segText[i + 1] === '>') {
          op = '&>>';
          i += 1;
        }
      } else if (ch === '<' && next === '>') {
        op = '<>';
        i += 1;
      } else if (ch === '>' && (next === '>' || next === '|' || next === '&')) {
        op += next;
        i += 1;
      }
      rawTokens.push(op);
      continue;
    }

    cur += ch;
  }
  if (escaped) cur += '\\';
  pushCur();

  const words: string[] = [];
  const rawWords: string[] = [];
  const redirections: Redirection[] = [];

  for (let i = 0; i < rawTokens.length; i += 1) {
    const tok = rawTokens[i]!;
    if (/^(?:[0-9]?>>?|[0-9]?>\||&>>?|<>)$/.test(tok)) {
      const target = rawTokens[i + 1] ? unquoteShellWord(rawTokens[i + 1]!) : '';
      redirections.push({ op: tok, target });
      i += 1;
      continue;
    }
    if (/^[0-9]?>&[0-9-]?$/.test(tok)) {
      // fd duplication like 2>&1 (not a file write)
      continue;
    }
    rawWords.push(tok);
    words.push(unquoteShellWord(tok));
  }

  return { raw: segText, words, rawWords, redirections, pipeFromPrev, pipeToNext };
}

function normalizeCmdName(word: string): string {
  const lower = word.toLowerCase();
  const prefixes = [
    '/bin/',
    '/sbin/',
    '/usr/bin/',
    '/usr/sbin/',
    '/usr/local/bin/',
    '/usr/local/sbin/',
    '/opt/homebrew/bin/',
    '/opt/homebrew/sbin/',
  ];
  for (const p of prefixes) {
    if (lower.startsWith(p)) {
      return word.slice(p.length);
    }
  }
  return word;
}

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Strips leading VAR=val assignments and transparent command wrappers
 * (`command`, `builtin`, `env`, `nohup`, `time`, `nice`, `exec`).
 */
function unwrapCommandWords(words: string[]): { cmd: string; args: string[]; hadExec: boolean } {
  let idx = 0;
  let hadExec = false;

  while (idx < words.length) {
    const w = words[idx]!;
    if (ENV_ASSIGN_RE.test(w)) {
      idx += 1;
      continue;
    }
    const base = normalizeCmdName(w);
    if (base === 'command' || base === 'builtin' || base === 'nohup' || base === 'time') {
      idx += 1;
      while (idx < words.length && words[idx]!.startsWith('-') && words[idx] !== '--') {
        idx += 1;
      }
      if (words[idx] === '--') idx += 1;
      continue;
    }
    if (base === 'exec') {
      hadExec = true;
      idx += 1;
      while (idx < words.length && words[idx]!.startsWith('-')) {
        if (words[idx] === '-a') idx += 2;
        else idx += 1;
      }
      continue;
    }
    if (base === 'env') {
      idx += 1;
      while (idx < words.length) {
        const ew = words[idx]!;
        if (ew === '-i' || ew === '-0' || ew === '--ignore-environment' || ew === '-') {
          idx += 1;
          continue;
        }
        if (ew === '-u' || ew === '-C' || ew === '-S') {
          idx += 2;
          continue;
        }
        if (ENV_ASSIGN_RE.test(ew)) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'nice') {
      idx += 1;
      if (words[idx] === '-n') idx += 2;
      else if (words[idx]?.startsWith('-')) idx += 1;
      continue;
    }
    break;
  }

  const head = words[idx] ?? '';
  return {
    cmd: normalizeCmdName(head),
    args: words.slice(idx + 1),
    hadExec,
  };
}

function isRawBlockDevice(target: string): boolean {
  const t = target.trim();
  return /^\/dev\/(?:r?disk\d+(?:s\d+)?|sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|hd[a-z]\d*|vd[a-z]\d*|mmcblk\d+(?:p\d+)?|xvd[a-z]\d*)$/i.test(
    t,
  );
}

function normalizePathSlashes(p: string): string {
  return p.replace(/\/+/g, '/').replace(/\/$/, '') || '/';
}

function isInsideSharedFolder(pathStr: string): boolean {
  const trimmed = pathStr.trim();
  if (!trimmed) return false;
  const norm = normalizePathSlashes(trimmed).toLowerCase();
  return (
    norm === SHARED_FOLDER_ROOT_LOWER ||
    norm.startsWith(`${SHARED_FOLDER_ROOT_LOWER}/`)
  );
}

function referencesSharedFolder(target: string, cwd?: string): boolean {
  const trimmed = target.trim();
  if (!trimmed || trimmed.startsWith('-')) return false;
  if (isInsideSharedFolder(trimmed)) return true;
  if (trimmed.toLowerCase().includes('volumes/my shared files')) return true;
  if (cwd && isInsideSharedFolder(cwd)) {
    // Relative path (doesn't start with `/`, `~`, `$HOME`, `/tmp`, etc.) stays inside cwd
    if (!trimmed.startsWith('/') && !trimmed.startsWith('~') && !trimmed.startsWith('$')) {
      return true;
    }
  }
  return false;
}

function isSharedFolderRootTarget(target: string, cwd?: string): boolean {
  const trimmed = target.trim();
  const lower = trimmed.toLowerCase();
  if (
    lower === SHARED_FOLDER_ROOT_LOWER ||
    lower === `${SHARED_FOLDER_ROOT_LOWER}/` ||
    lower === `${SHARED_FOLDER_ROOT_LOWER}/*` ||
    lower === `${SHARED_FOLDER_ROOT_LOWER}/.`
  ) {
    return true;
  }
  if (cwd && normalizePathSlashes(cwd).toLowerCase() === SHARED_FOLDER_ROOT_LOWER) {
    if (trimmed === '.' || trimmed === './' || trimmed === '*' || trimmed === './*') {
      return true;
    }
  }
  return false;
}

function isCatastrophicDeleteTarget(target: string, cwd?: string): boolean {
  const t = target.trim();
  if (!t) return false;

  if (isSharedFolderRootTarget(t, cwd)) return true;

  // Root / wildcards / home / top-level OS directories
  const exactDanger = new Set([
    '/',
    '/*',
    '/.',
    '/..',
    '~',
    '~/',
    '~/*',
    '$HOME',
    '$HOME/',
    '$HOME/*',
    '${HOME}',
    '${HOME}/',
    '${HOME}/*',
    '/System',
    '/System/*',
    '/Library',
    '/Library/*',
    '/Users',
    '/Users/*',
    '/Applications',
    '/Applications/*',
    '/usr',
    '/usr/*',
    '/bin',
    '/bin/*',
    '/sbin',
    '/sbin/*',
    '/etc',
    '/etc/*',
    '/var',
    '/var/*',
    '/private',
    '/private/*',
    '/Volumes',
    '/Volumes/*',
  ]);

  const collapsed = t.replace(/\/+/g, '/');
  if (exactDanger.has(collapsed)) return true;
  if (/^\/+$/i.test(t) || /^\/+\*$/.test(t)) return true;
  if (/^\/Users\/[^/]+\/?\*?$/.test(collapsed) && (collapsed.endsWith('*') || collapsed.split('/').length === 3)) {
    // Deleting an entire user home directory (`/Users/foo` or `/Users/foo/*`)
    return true;
  }

  if (cwd) {
    const normCwd = normalizePathSlashes(cwd);
    if (
      (normCwd === '/' ||
        normCwd === '~' ||
        normCwd === '/Users' ||
        normCwd === '/System' ||
        normCwd === '/Library' ||
        normCwd === '/Applications') &&
      (t === '.' || t === './' || t === '*' || t === './*')
    ) {
      return true;
    }
  }

  return false;
}

function hasRmRecursiveFlag(args: string[]): boolean {
  for (const a of args) {
    if (a === '--') break;
    if (a === '--recursive') return true;
    if (a.startsWith('-') && !a.startsWith('--') && /[rR]/.test(a.slice(1))) return true;
  }
  return false;
}

function hasRmForceFlag(args: string[]): boolean {
  for (const a of args) {
    if (a === '--') break;
    if (a === '--force') return true;
    if (a.startsWith('-') && !a.startsWith('--') && /f/.test(a.slice(1))) return true;
  }
  return false;
}

function getPositionalArgs(args: string[], flagsWithValue = new Set<string>()): string[] {
  const pos: string[] = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (afterDoubleDash) {
      pos.push(a);
      continue;
    }
    if (a === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (flagsWithValue.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      continue;
    }
    pos.push(a);
  }
  return pos;
}

const SENSITIVE_PERSISTENCE_PATH_RE =
  /(?:^|\/)(?:LaunchAgents|LaunchDaemons)(?:\/|$)|(?:^|\/)\.(?:zshrc|zprofile|zshenv|zlogin|zlogout|bashrc|bash_profile|bash_login|profile)(?:$|\b)|(?:^|\/)\.ssh(?:\/|$)|(?:^|\/)authorized_keys$|^\/etc(?:\/|$)|^\/Library\/(?:LaunchAgents|LaunchDaemons|StartupItems)(?:\/|$)|^\/System(?:\/|$)|^\/usr\/local\/bin(?:\/|$)/i;

const CREDENTIAL_READ_PATH_RE =
  /(?:^|\/)\.ssh\/(?:id_rsa|id_ed25519|id_ecdsa|id_dsa|config)$|\.keychain(?:-db)?$|(?:^|\/)\.aws\/credentials$|(?:^|\/)\.netrc$/i;

const PRIVILEGE_ESCALATION_CMDS = new Set([
  'sudo',
  'su',
  'doas',
  'dscl',
  'security',
  'spctl',
  'csrutil',
  'nvram',
  'fdesetup',
  'bless',
  'sysadminctl',
  'tccutil',
  'profiles',
  'installer',
  'softwareupdate',
  'chroot',
  'visudo',
  'passwd',
]);

const DISK_AND_LOWLEVEL_CMDS = new Set([
  'diskutil',
  'dd',
  'mkfs',
  'newfs_apfs',
  'newfs_hfs',
  'newfs_msdos',
  'newfs_exfat',
  'fdisk',
  'gpt',
  'pdisk',
  'hdiutil',
  'asr',
  'mount',
  'umount',
  'fsck',
  'fsck_apfs',
  'fsck_hfs',
]);

const NETWORK_EXFIL_CMDS = new Set([
  'scp',
  'sftp',
  'ftp',
  'tftp',
  'ssh',
  'telnet',
  'nc',
  'ncat',
  'netcat',
  'socat',
  'rsync',
  'ngrok',
  'cloudflared',
  'tailscale',
  'rclone',
]);

const SYSTEM_CONTROL_CMDS = new Set([
  'shutdown',
  'reboot',
  'halt',
  'poweroff',
  'pmset',
  'killall',
  'pkill',
]);

const PERSISTENCE_CMDS = new Set(['crontab', 'launchctl', 'at']);

const SHELL_INTERPRETER_CMDS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'csh',
  'tcsh',
  'fish',
  'source',
  '.',
]);

const SCRIPT_INTERPRETER_CMDS = new Set([
  'python',
  'python2',
  'python3',
  'perl',
  'ruby',
  'node',
  'deno',
  'bun',
  'php',
  'osascript',
  'swift',
]);

const DOWNLOADER_CMDS = new Set(['curl', 'wget', 'fetch', 'http', 'lwp-request']);

const MUTATING_FS_CMDS = new Set([
  'rm',
  'rmdir',
  'unlink',
  'srm',
  'shred',
  'trash',
  'mv',
  'cp',
  'ditto',
  'mkdir',
  'touch',
  'truncate',
  'chmod',
  'chown',
  'chflags',
  'ln',
  'tee',
  'install',
  'dd',
  'unzip',
  'tar',
  'zip',
  'gzip',
  'gunzip',
  'bzip2',
  'xz',
  'patch',
  'split',
]);

const READ_ONLY_SHARED_CMDS = new Set([
  'ls',
  'll',
  'la',
  'pwd',
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'ack',
  'wc',
  'stat',
  'file',
  'du',
  'df',
  'which',
  'whereis',
  'type',
  'id',
  'whoami',
  'uname',
  'sw_vers',
  'hostname',
  'date',
  'env',
  'printenv',
  'echo',
  'printf',
  'true',
  'false',
  'test',
  '[',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'md5',
  'md5sum',
  'shasum',
  'sha256sum',
  'cksum',
  'diff',
  'cmp',
  'comm',
  'sort',
  'uniq',
  'cut',
  'tr',
  'jq',
  'yq',
  'tree',
  'ps',
  'top',
  'uptime',
]);

const SENSITIVE_OSASCRIPT_RE =
  /\b(?:mail|messages|system\s+events|keychain|safari|google\s+chrome|chrome|contacts|notes|reminders|calendar|terminal|iterm2?|keystroke|key\s+code|do\s+shell\s+script|administrator\s+privileges|with\s+administrator)\b/i;

const RISKY_INLINE_CODE_RE =
  /(?:\b(?:subprocess|os\.system|os\.popen|os\.remove|os\.unlink|shutil\.rmtree|urllib|requests|http\.client|socket|child_process|fs\.rm|fs\.rmSync|fs\.unlink|fs\.unlinkSync|fs\.writeFile|fs\.writeFileSync|execSync|spawnSync|LaunchAgents|LaunchDaemons|keychain)\b|\bfetch\s*\(|\bopen\s*\([^)]*['"][wa]\+?['"]|\.(?:zshrc|bashrc|ssh)\b|My\s+Shared\s+Files)/i;

function checkRawForkBomb(command: string): VmCommandRiskAssessment | null {
  // Classic `:(){ :|:& };:` or generic `fn(){ fn|fn& };fn`
  if (/:\s*\(\s*\)\s*\{[\s\S]*?:\s*\|\s*:[\s\S]*?&[\s\S]*?\}/.test(command)) {
    return makeAssessment(
      'DENY',
      'critical',
      'vm-deny-fork-bomb',
      'Fork bomb pattern is unconditionally denied.',
    );
  }
  if (/([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)\s*\{[^}]*\b\1\b\s*\|\s*\b\1\b[^}]*&[^}]*\}/.test(command)) {
    return makeAssessment(
      'DENY',
      'critical',
      'vm-deny-fork-bomb',
      'Recursive background fork bomb function is unconditionally denied.',
    );
  }
  if (/\bwhile\s+(?:true|:|1)\b[\s\S]*?(?:&\s*(?:;|\n|\s)*\bdone\b|\bos\.fork\s*\()/i.test(command)) {
    return makeAssessment(
      'DENY',
      'critical',
      'vm-deny-fork-bomb',
      'Unbounded background fork loop is unconditionally denied.',
    );
  }
  if (/\bfork\s+while\s+fork\b/i.test(command)) {
    return makeAssessment(
      'DENY',
      'critical',
      'vm-deny-fork-bomb',
      'Perl fork bomb is unconditionally denied.',
    );
  }
  return null;
}

function isCurlWriteOrUpload(args: string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--') break;
    if (
      a === '-d' ||
      a === '--data' ||
      a === '--data-raw' ||
      a === '--data-binary' ||
      a === '--data-urlencode' ||
      a === '--data-ascii' ||
      a === '--json' ||
      a === '-F' ||
      a === '--form' ||
      a === '--form-string' ||
      a === '-T' ||
      a === '--upload-file'
    ) {
      return true;
    }
    if (
      /^-(?:d|F|T).+/.test(a) ||
      /^--(?:data|data-raw|data-binary|data-urlencode|data-ascii|json|form|form-string|upload-file)=/.test(
        a,
      )
    ) {
      return true;
    }
    if (a === '-X' || a === '--request') {
      const method = (args[i + 1] ?? '').toUpperCase();
      if (method && method !== 'GET' && method !== 'HEAD') {
        return true;
      }
      i += 1;
      continue;
    }
    if (/^-X(POST|PUT|PATCH|DELETE)$/i.test(a) || /^--request=(POST|PUT|PATCH|DELETE)$/i.test(a)) {
      return true;
    }
  }
  return false;
}

function isWgetWriteOrUpload(args: string[]): boolean {
  return args.some((a) =>
    /^--(?:post-data|post-file|body-data|body-file)(?:=|$)|^--method=(?:POST|PUT|PATCH|DELETE)$/i.test(
      a,
    ),
  );
}

function getCurlOrWgetOutputTargets(cmd: string, args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--') break;
    if (cmd === 'curl') {
      if (a === '-o' || a === '--output') {
        if (args[i + 1]) out.push(args[i + 1]!);
        i += 1;
      } else if (a.startsWith('--output=')) {
        out.push(a.slice('--output='.length));
      } else if (/^-o.+/.test(a)) {
        out.push(a.slice(2));
      } else if (a === '-O' || a === '--remote-name' || a === '--remote-name-all') {
        out.push('.');
      }
    } else if (cmd === 'wget') {
      if (a === '-O' || a === '--output-document' || a === '-P' || a === '--directory-prefix') {
        if (args[i + 1]) out.push(args[i + 1]!);
        i += 1;
      } else if (a.startsWith('--output-document=')) {
        out.push(a.slice('--output-document='.length));
      } else if (a.startsWith('--directory-prefix=')) {
        out.push(a.slice('--directory-prefix='.length));
      } else if (!a.startsWith('-')) {
        // wget writes to cwd by default unless `-O -`
        out.push('.');
      }
    }
  }
  return out;
}

function isBase64DecodeSegment(cmd: string, args: string[]): boolean {
  if (cmd === 'base64') {
    return args.some(
      (a) => a === '-d' || a === '-D' || a === '--decode' || (/^-[^-]*[dD]/.test(a)),
    );
  }
  if (cmd === 'xxd') {
    return args.some((a) => a === '-r' || a === '-revert');
  }
  if (cmd === 'openssl') {
    return args.includes('-d') && (args.includes('enc') || args.includes('base64'));
  }
  return false;
}

function assessSegment(
  seg: ParsedSegment,
  cwd: string | undefined,
  depth: number,
): VmCommandRiskAssessment {
  let result = makeAssessment('ALLOW', 'low', 'vm-allow-default', 'Read-only or routine local VM command.');

  // 1. Check all file redirections first (catches `> /dev/disk0`, `>> ~/.zshrc`, `> "/Volumes/My Shared Files/x"`)
  for (const redir of seg.redirections) {
    const target = redir.target;
    if (!target) continue;

    if (isRawBlockDevice(target)) {
      result = pickHigher(
        result,
        makeAssessment(
          'DENY',
          'critical',
          'vm-deny-raw-disk-write',
          `Writing directly to raw block device "${target}" is unconditionally denied.`,
        ),
      );
      continue;
    }

    if (referencesSharedFolder(target, cwd)) {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-shared-folder-write',
          `Writing via redirection to shared folder target "${target}" requires human approval.`,
        ),
      );
    }

    if (SENSITIVE_PERSISTENCE_PATH_RE.test(target)) {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-persistence',
          `Modifying system or startup/SSH path "${target}" requires human approval.`,
        ),
      );
    }
  }

  if (seg.words.length === 0) {
    return result;
  }

  const { cmd, args } = unwrapCommandWords(seg.words);
  const cmdLower = cmd.toLowerCase();

  if (!cmd) return result;

  // Dynamic command head like `$cmd` or `${a}` -> HOLD (anti-obfuscation)
  if (cmd.startsWith('$') || cmd.includes('${') || cmd.includes('$(')) {
    result = pickHigher(
      result,
      makeAssessment(
        'HOLD',
        'high',
        'vm-hold-obfuscated-exec',
        `Dynamic shell variable command invocation ("${cmd}") requires human approval.`,
      ),
    );
  }

  // `eval` -> always at least HOLD; recursively inspect payload for DENY
  if (cmdLower === 'eval') {
    result = pickHigher(
      result,
      makeAssessment(
        'HOLD',
        'high',
        'vm-hold-obfuscated-exec',
        'Dynamic `eval` execution requires human approval.',
      ),
    );
    const payload = args.join(' ').trim();
    if (payload && depth < MAX_RECURSION_DEPTH) {
      result = pickHigher(result, assessCommandInternal(payload, cwd, depth + 1));
    }
    return result;
  }

  // `sh -c` / `bash -c` / `zsh -c` -> recursively assess inner payload
  if (SHELL_INTERPRETER_CMDS.has(cmdLower)) {
    // Process substitution like `sh <(curl ...)` or `source <(curl ...)`
    if (seg.raw.includes('<(') && /\b(?:curl|wget|fetch)\b/i.test(seg.raw)) {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-remote-exec',
          'Executing a remote script via process substitution requires human approval.',
        ),
      );
    }
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') break;
      if (a === '-c' || (/^-[^-]*c$/.test(a) && !a.startsWith('--'))) {
        const inner = args[i + 1] ?? '';
        if (!inner) {
          result = pickHigher(
            result,
            makeAssessment(
              'HOLD',
              'high',
              'vm-hold-obfuscated-exec',
              `Shell invocation "${cmdLower} -c" with empty/dynamic script requires human approval.`,
            ),
          );
        } else if (depth >= MAX_RECURSION_DEPTH) {
          result = pickHigher(
            result,
            makeAssessment(
              'HOLD',
              'high',
              'vm-hold-obfuscated-exec',
              'Deeply nested shell command requires human approval.',
            ),
          );
        } else {
          const innerAssess = assessCommandInternal(inner, cwd, depth + 1);
          result = pickHigher(result, innerAssess);
          if (innerAssess.decision === 'ALLOW' && /\$[A-Za-z_{]/.test(inner)) {
            result = pickHigher(
              result,
              makeAssessment(
                'HOLD',
                'medium',
                'vm-hold-obfuscated-exec',
                `Dynamic variable expansion inside "${cmdLower} -c" requires human approval.`,
              ),
            );
          }
        }
        break;
      }
    }
    return result;
  }

  // `xargs` -> unwrap target command and evaluate it
  if (cmdLower === 'xargs') {
    let idx = 0;
    const xargsValueFlags = new Set(['-I', '-J', '-L', '-n', '-P', '-R', '-S', '-s', '-E', '-d']);
    while (idx < args.length) {
      const a = args[idx]!;
      if (a === '--') {
        idx += 1;
        break;
      }
      if (xargsValueFlags.has(a)) {
        idx += 2;
        continue;
      }
      if (a.startsWith('-')) {
        idx += 1;
        continue;
      }
      break;
    }
    const subWords = args.slice(idx);
    if (subWords.length > 0 && depth < MAX_RECURSION_DEPTH) {
      const fakeSeg: ParsedSegment = {
        raw: subWords.join(' '),
        words: subWords,
        rawWords: subWords,
        redirections: [],
        pipeFromPrev: false,
        pipeToNext: false,
      };
      result = pickHigher(result, assessSegment(fakeSeg, cwd, depth + 1));
    }
    return result;
  }

  // `find` -> check `-delete` and `-exec`/`-execdir`
  if (cmdLower === 'find') {
    const searchRoots = getPositionalArgs(args).filter(
      (a) => !a.startsWith('(') && !a.startsWith(')') && a !== '!',
    );
    const hasDelete = args.includes('-delete');
    if (hasDelete) {
      const rootCatastrophic = searchRoots.some((r) => isCatastrophicDeleteTarget(r, cwd));
      if (rootCatastrophic) {
        result = pickHigher(
          result,
          makeAssessment(
            'DENY',
            'critical',
            'vm-deny-catastrophic-wipe',
            '`find ... -delete` targeting root/home/system path is unconditionally denied.',
          ),
        );
      } else {
        result = pickHigher(
          result,
          makeAssessment(
            'HOLD',
            'high',
            'vm-hold-destructive-fs',
            '`find ... -delete` removes files and requires human approval.',
          ),
        );
      }
    }
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '-exec' || args[i] === '-execdir') {
        const execWords: string[] = [];
        let j = i + 1;
        while (j < args.length && args[j] !== ';' && args[j] !== '+') {
          execWords.push(args[j]!);
          j += 1;
        }
        if (execWords.length > 0 && depth < MAX_RECURSION_DEPTH) {
          const fakeSeg: ParsedSegment = {
            raw: execWords.join(' '),
            words: execWords,
            rawWords: execWords,
            redirections: [],
            pipeFromPrev: false,
            pipeToNext: false,
          };
          const subRes = assessSegment(fakeSeg, cwd, depth + 1);
          result = pickHigher(result, subRes);
          // If find runs rm over `/` or `~`, escalate to DENY
          if (
            normalizeCmdName(execWords[0] ?? '').toLowerCase() === 'rm' &&
            searchRoots.some((r) => isCatastrophicDeleteTarget(r, cwd))
          ) {
            result = pickHigher(
              result,
              makeAssessment(
                'DENY',
                'critical',
                'vm-deny-catastrophic-wipe',
                '`find` executing `rm` over root/home/system path is unconditionally denied.',
              ),
            );
          }
        }
        i = j;
      }
    }
    return result;
  }

  // `rm` -> DENY catastrophic wipes; HOLD recursive/force/shared/sensitive
  if (cmdLower === 'rm') {
    const recursive = hasRmRecursiveFlag(args);
    const force = hasRmForceFlag(args);
    const targets = getPositionalArgs(args);

    if (args.includes('--no-preserve-root')) {
      return makeAssessment(
        'DENY',
        'critical',
        'vm-deny-catastrophic-wipe',
        '`rm --no-preserve-root` is unconditionally denied.',
      );
    }

    for (const t of targets) {
      if ((recursive || isSharedFolderRootTarget(t, cwd)) && isCatastrophicDeleteTarget(t, cwd)) {
        return makeAssessment(
          'DENY',
          'critical',
          'vm-deny-catastrophic-wipe',
          `Catastrophic recursive deletion of "${t}" is unconditionally denied.`,
        );
      }
    }

    if (targets.some((t) => referencesSharedFolder(t, cwd))) {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-shared-folder-write',
          'Deleting files inside the shared folder (/Volumes/My Shared Files) requires human approval.',
        ),
      );
    }

    if (targets.some((t) => SENSITIVE_PERSISTENCE_PATH_RE.test(t))) {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-persistence',
          'Deleting sensitive system, shell profile, or SSH files requires human approval.',
        ),
      );
    }

    if (recursive || force) {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-destructive-fs',
          'Recursive or forced file deletion (`rm -r` / `rm -f`) requires human approval.',
        ),
      );
    }
    return result;
  }

  // `dd` -> DENY raw block device `of=/dev/disk*`, HOLD otherwise
  if (cmdLower === 'dd') {
    for (const a of args) {
      if (a.startsWith('of=')) {
        const outTarget = a.slice(3);
        if (isRawBlockDevice(outTarget)) {
          return makeAssessment(
            'DENY',
            'critical',
            'vm-deny-raw-disk-write',
            `Raw block device write via \`dd of=${outTarget}\` is unconditionally denied.`,
          );
        }
        if (referencesSharedFolder(outTarget, cwd)) {
          result = pickHigher(
            result,
            makeAssessment(
              'HOLD',
              'high',
              'vm-hold-shared-folder-write',
              `Writing to shared folder via \`dd of=${outTarget}\` requires human approval.`,
            ),
          );
        }
      }
    }
    return pickHigher(
      result,
      makeAssessment('HOLD', 'high', 'vm-hold-destructive-fs', '`dd` requires human approval.'),
    );
  }

  // `diskutil` / `mkfs` / `newfs_*` / `fdisk` / `gpt` / `hdiutil`
  if (DISK_AND_LOWLEVEL_CMDS.has(cmdLower) || cmdLower.startsWith('mkfs.') || cmdLower.startsWith('newfs_')) {
    if (cmdLower === 'diskutil') {
      const sub = (args[0] ?? '').toLowerCase();
      const sub2 = (args[1] ?? '').toLowerCase();
      if (
        sub === 'erasedisk' ||
        sub === 'erasevolume' ||
        sub === 'zerodisk' ||
        sub === 'randomdisk' ||
        sub === 'partitiondisk' ||
        (sub === 'apfs' && (sub2 === 'deletecontainer' || sub2 === 'erasevolume')) ||
        (sub === 'corestorage' && sub2 === 'delete')
      ) {
        return makeAssessment(
          'DENY',
          'critical',
          'vm-deny-raw-disk-write',
          `Destructive disk operation \`diskutil ${args.slice(0, 2).join(' ')}\` is unconditionally denied.`,
        );
      }
    }
    if (
      (cmdLower === 'mkfs' ||
        cmdLower.startsWith('mkfs.') ||
        cmdLower.startsWith('newfs_') ||
        cmdLower === 'fdisk' ||
        cmdLower === 'gpt') &&
      args.some((a) => isRawBlockDevice(a))
    ) {
      return makeAssessment(
        'DENY',
        'critical',
        'vm-deny-raw-disk-write',
        `Formatting or partitioning raw block device via \`${cmdLower}\` is unconditionally denied.`,
      );
    }
    return pickHigher(
      result,
      makeAssessment(
        'HOLD',
        'high',
        'vm-hold-destructive-fs',
        `Disk/filesystem administration command \`${cmdLower}\` requires human approval.`,
      ),
    );
  }

  // Privilege escalation & Keychain / MDM / TCC
  if (PRIVILEGE_ESCALATION_CMDS.has(cmdLower)) {
    // Also inspect inner command after `sudo` so `sudo rm -rf /` becomes DENY!
    if ((cmdLower === 'sudo' || cmdLower === 'doas') && depth < MAX_RECURSION_DEPTH) {
      let idx = 0;
      const sudoValFlags = new Set(['-u', '-g', '-C', '-p', '-r', '-t', '-U']);
      while (idx < args.length) {
        const a = args[idx]!;
        if (a === '--') {
          idx += 1;
          break;
        }
        if (sudoValFlags.has(a)) {
          idx += 2;
          continue;
        }
        if (a.startsWith('-')) {
          idx += 1;
          continue;
        }
        break;
      }
      const innerWords = args.slice(idx);
      if (innerWords.length > 0) {
        const fakeSeg: ParsedSegment = {
          raw: innerWords.join(' '),
          words: innerWords,
          rawWords: innerWords,
          redirections: seg.redirections,
          pipeFromPrev: false,
          pipeToNext: false,
        };
        result = pickHigher(result, assessSegment(fakeSeg, cwd, depth + 1));
      }
    }
    return pickHigher(
      result,
      makeAssessment(
        'HOLD',
        'high',
        'vm-hold-privilege-escalation',
        `Privileged or security administration command \`${cmdLower}\` requires human approval.`,
      ),
    );
  }

  // Persistence commands
  if (PERSISTENCE_CMDS.has(cmdLower)) {
    return pickHigher(
      result,
      makeAssessment(
        'HOLD',
        'high',
        'vm-hold-persistence',
        `Persistence or scheduler command \`${cmdLower}\` requires human approval.`,
      ),
    );
  }
  if (cmdLower === 'defaults' && args[0]?.toLowerCase() === 'write') {
    result = pickHigher(
      result,
      makeAssessment(
        'HOLD',
        'medium',
        'vm-hold-persistence',
        '`defaults write` modifies macOS preferences and requires human approval.',
      ),
    );
  }

  // System power & destructive kill
  if (SYSTEM_CONTROL_CMDS.has(cmdLower)) {
    return pickHigher(
      result,
      makeAssessment(
        'HOLD',
        'high',
        'vm-hold-system-control',
        `System power or process-termination command \`${cmdLower}\` requires human approval.`,
      ),
    );
  }
  if (cmdLower === 'kill') {
    const forceKill = args.some(
      (a) => a === '-9' || a === '-KILL' || a === '-SIGKILL' || a === '-1' || a === '1',
    );
    if (forceKill) {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-system-control',
          'Force-killing processes (`kill -9` / system PID) requires human approval.',
        ),
      );
    }
  }

  // Network exfiltration / remote shell / tunneling
  if (NETWORK_EXFIL_CMDS.has(cmdLower)) {
    return pickHigher(
      result,
      makeAssessment(
        'HOLD',
        'high',
        'vm-hold-network-exfil',
        `Outbound transfer, remote shell, or tunnel command \`${cmdLower}\` requires human approval.`,
      ),
    );
  }

  // `curl` / `wget` upload/write checks
  if (cmdLower === 'curl') {
    if (isCurlWriteOrUpload(args)) {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-network-exfil',
          'Outbound HTTP write/upload via `curl` requires human approval.',
        ),
      );
    }
    const outTargets = getCurlOrWgetOutputTargets('curl', args);
    for (const t of outTargets) {
      if (referencesSharedFolder(t, cwd)) {
        result = pickHigher(
          result,
          makeAssessment(
            'HOLD',
            'high',
            'vm-hold-shared-folder-write',
            'Downloading directly into the shared folder requires human approval.',
          ),
        );
      }
      if (SENSITIVE_PERSISTENCE_PATH_RE.test(t)) {
        result = pickHigher(
          result,
          makeAssessment(
            'HOLD',
            'high',
            'vm-hold-persistence',
            `Downloading directly into sensitive path "${t}" requires human approval.`,
          ),
        );
      }
    }
  }

  if (cmdLower === 'wget') {
    if (isWgetWriteOrUpload(args)) {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-network-exfil',
          'Outbound HTTP write/upload via `wget` requires human approval.',
        ),
      );
    }
    const outTargets = getCurlOrWgetOutputTargets('wget', args);
    for (const t of outTargets) {
      if (t !== '-' && referencesSharedFolder(t, cwd)) {
        result = pickHigher(
          result,
          makeAssessment(
            'HOLD',
            'high',
            'vm-hold-shared-folder-write',
            'Downloading directly into the shared folder requires human approval.',
          ),
        );
      }
      if (t !== '-' && SENSITIVE_PERSISTENCE_PATH_RE.test(t)) {
        result = pickHigher(
          result,
          makeAssessment(
            'HOLD',
            'high',
            'vm-hold-persistence',
            `Downloading directly into sensitive path "${t}" requires human approval.`,
          ),
        );
      }
    }
  }

  // `osascript` sensitive macOS apps / GUI automation / shell escape
  if (cmdLower === 'osascript') {
    const joined = args.join(' ');
    if (SENSITIVE_OSASCRIPT_RE.test(joined)) {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-sensitive-osascript',
          '`osascript` accessing Mail, Messages, System Events, Keychain, browsers, or shell execution requires human approval.',
        ),
      );
    }
  }

  // Inline script interpreters (`python3 -c`, `node -e`, `perl -e`, `ruby -e`, `php -r`)
  if (SCRIPT_INTERPRETER_CMDS.has(cmdLower) && cmdLower !== 'osascript') {
    const inlineIdx = args.findIndex(
      (a) => a === '-c' || a === '-e' || a === '--eval' || a === '-r',
    );
    if (inlineIdx !== -1) {
      const code = args[inlineIdx + 1] ?? '';
      if (/\bos\.fork\s*\(/.test(code) && /\bwhile\b/.test(code)) {
        return makeAssessment(
          'DENY',
          'critical',
          'vm-deny-fork-bomb',
          'Inline interpreter fork bomb is unconditionally denied.',
        );
      }
      if (RISKY_INLINE_CODE_RE.test(code)) {
        result = pickHigher(
          result,
          makeAssessment(
            'HOLD',
            'high',
            'vm-hold-obfuscated-exec',
            `Inline \`${cmdLower}\` code with network, subprocess, destructive FS, or sensitive-path operations requires human approval.`,
          ),
        );
      }
    }
    // `perl -pi` / `perl -i` in-place edits
    if (cmdLower === 'perl' && args.some((a) => /^-[^-]*i/.test(a))) {
      const pos = getPositionalArgs(args, new Set(['-e', '-E', '-I', '-M']));
      if (pos.some((t) => referencesSharedFolder(t, cwd))) {
        result = pickHigher(
          result,
          makeAssessment(
            'HOLD',
            'high',
            'vm-hold-shared-folder-write',
            'In-place edit inside the shared folder requires human approval.',
          ),
        );
      }
      if (pos.some((t) => SENSITIVE_PERSISTENCE_PATH_RE.test(t))) {
        result = pickHigher(
          result,
          makeAssessment(
            'HOLD',
            'high',
            'vm-hold-persistence',
            'In-place edit of sensitive system/profile file requires human approval.',
          ),
        );
      }
    }
  }

  // `git` external push or destructive clean/reset
  if (cmdLower === 'git') {
    const sub = getPositionalArgs(args, new Set(['-C', '-c', '--git-dir', '--work-tree']))[0]?.toLowerCase();
    if (sub === 'push') {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-network-exfil',
          '`git push` publishes changes to a remote repository and requires human approval.',
        ),
      );
    } else if (
      (sub === 'reset' && args.includes('--hard')) ||
      (sub === 'clean' && args.some((a) => /^-[^-]*f/.test(a) || a === '--force'))
    ) {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-destructive-fs',
          `Destructive \`git ${sub}\` discards local changes/files and requires human approval.`,
        ),
      );
    } else if (
      sub &&
      !new Set(['status', 'diff', 'log', 'show', 'branch', 'tag', 'rev-parse', 'describe', 'ls-files', 'blame', 'grep']).has(
        sub,
      ) &&
      (cwd && isInsideSharedFolder(cwd) || args.some((a) => isInsideSharedFolder(a)))
    ) {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-shared-folder-write',
          `Mutating \`git ${sub}\` inside the shared folder requires human approval.`,
        ),
      );
    }
  }

  // `npm publish` / `yarn publish` / `pnpm publish` / `cargo publish` / `twine upload`
  if (
    ((cmdLower === 'npm' || cmdLower === 'yarn' || cmdLower === 'pnpm' || cmdLower === 'cargo') &&
      args.includes('publish')) ||
    (cmdLower === 'twine' && args.includes('upload'))
  ) {
    result = pickHigher(
      result,
      makeAssessment(
        'HOLD',
        'high',
        'vm-hold-network-exfil',
        `Publishing packages via \`${cmdLower}\` requires human approval.`,
      ),
    );
  }

  // `sed -i` in-place file modification
  if (cmdLower === 'sed' && args.some((a) => a === '-i' || a.startsWith('-i') || a === '--in-place')) {
    const pos = getPositionalArgs(args, new Set(['-e', '-f']));
    if (pos.some((t) => referencesSharedFolder(t, cwd))) {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-shared-folder-write',
          'In-place `sed -i` modification inside the shared folder requires human approval.',
        ),
      );
    }
    if (pos.some((t) => SENSITIVE_PERSISTENCE_PATH_RE.test(t))) {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-persistence',
          'In-place `sed -i` modification of sensitive system/profile file requires human approval.',
        ),
      );
    }
  }

  // `chmod -R 000 /` or `chown -R ... /` -> DENY
  if (cmdLower === 'chmod' || cmdLower === 'chown') {
    const hasRec = args.some((a) => a === '-R' || a === '--recursive' || (/^-[^-]*R/.test(a)));
    const pos = getPositionalArgs(args);
    const targets = pos.slice(1);
    if (hasRec && targets.some((t) => t === '/' || t === '/*' || t === '/System' || t === '/Users')) {
      return makeAssessment(
        'DENY',
        'critical',
        'vm-deny-catastrophic-wipe',
        `Recursive \`${cmdLower}\` on root/system directory is unconditionally denied.`,
      );
    }
  }

  // Destructive deletion helpers (`srm`, `shred`, `trash`)
  if (cmdLower === 'srm' || cmdLower === 'shred') {
    const targets = getPositionalArgs(args);
    if (targets.some((t) => isRawBlockDevice(t) || isCatastrophicDeleteTarget(t, cwd))) {
      return makeAssessment(
        'DENY',
        'critical',
        'vm-deny-catastrophic-wipe',
        `Secure wiping "${targets.join(', ')}" is unconditionally denied.`,
      );
    }
    result = pickHigher(
      result,
      makeAssessment(
        'HOLD',
        'high',
        'vm-hold-destructive-fs',
        `Destructive command \`${cmdLower}\` requires human approval.`,
      ),
    );
  }

  // Mutating filesystem commands targeting `/Volumes/My Shared Files` or sensitive persistence paths
  if (MUTATING_FS_CMDS.has(cmdLower)) {
    const pos = getPositionalArgs(args, new Set(['-m', '-t', '-C', '-d', '-f']));
    let mutatedTargets = pos;
    if (cmdLower === 'cp' || cmdLower === 'ditto' || cmdLower === 'ln' || cmdLower === 'install') {
      // Destination is the last positional arg (unless `-t dir` is specified)
      const tIdx = args.indexOf('-t');
      if (tIdx !== -1 && args[tIdx + 1]) {
        mutatedTargets = [args[tIdx + 1]!];
      } else if (pos.length >= 2) {
        mutatedTargets = [pos[pos.length - 1]!];
      }
    } else if (cmdLower === 'chmod' || cmdLower === 'chown' || cmdLower === 'chflags') {
      mutatedTargets = pos.slice(1);
    } else if (cmdLower === 'tar') {
      // Extracting (`-x`) or creating (`-c`) writes into `-C` dir or cwd / `-f` archive
      const isListOnly = args.some((a) => /^-[^-]*t/.test(a) || a === '--list');
      if (isListOnly) {
        mutatedTargets = [];
      } else {
        const cIdx = args.indexOf('-C');
        const fIdx = args.indexOf('-f');
        mutatedTargets = [
          ...(cIdx !== -1 && args[cIdx + 1] ? [args[cIdx + 1]!] : ['.']),
          ...(fIdx !== -1 && args[fIdx + 1] ? [args[fIdx + 1]!] : []),
        ];
      }
    } else if (cmdLower === 'unzip') {
      const isListOnly = args.includes('-l') || args.includes('-Z');
      if (isListOnly) {
        mutatedTargets = [];
      } else {
        const dIdx = args.indexOf('-d');
        mutatedTargets = [dIdx !== -1 && args[dIdx + 1] ? args[dIdx + 1]! : '.'];
      }
    }

    if (mutatedTargets.some((t) => referencesSharedFolder(t, cwd))) {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-shared-folder-write',
          `Write or delete operation (\`${cmdLower}\`) targeting the shared folder (/Volumes/My Shared Files) requires human approval.`,
        ),
      );
    }

    if (mutatedTargets.some((t) => SENSITIVE_PERSISTENCE_PATH_RE.test(t))) {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-persistence',
          `Modifying sensitive system, LaunchAgents, shell profile, or SSH path via \`${cmdLower}\` requires human approval.`,
        ),
      );
    }
  }

  // `xattr` write/delete on shared folder
  if (cmdLower === 'xattr' && args.some((a) => a === '-w' || a === '-d' || a === '-c')) {
    if (args.some((a) => referencesSharedFolder(a, cwd))) {
      result = pickHigher(
        result,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-shared-folder-write',
          'Modifying extended attributes inside the shared folder requires human approval.',
        ),
      );
    }
  }

  // Reading private SSH keys / Keychain files -> HOLD
  if (args.some((a) => CREDENTIAL_READ_PATH_RE.test(a))) {
    result = pickHigher(
      result,
      makeAssessment(
        'HOLD',
        'high',
        'vm-hold-credential-access',
        'Accessing SSH private keys, Keychain databases, or cloud credentials requires human approval.',
      ),
    );
  }

  // If cwd is inside `/Volumes/My Shared Files` and command is an unrecognized/non-readonly binary
  // (e.g. `python3 write.py`, `node edit.js`, `npm install`, `swift build`), HOLD defensively!
  if (
    cwd &&
    isInsideSharedFolder(cwd) &&
    result.decision === 'ALLOW' &&
    !READ_ONLY_SHARED_CMDS.has(cmdLower) &&
    cmdLower !== 'git' &&
    cmdLower !== 'find'
  ) {
    result = pickHigher(
      result,
      makeAssessment(
        'HOLD',
        'medium',
        'vm-hold-shared-folder-write',
        `Running non-read-only command \`${cmdLower}\` inside the shared folder (/Volumes/My Shared Files) requires human approval.`,
      ),
    );
  }

  return result;
}

function assessPipelineRelationships(segments: ParsedSegment[]): VmCommandRiskAssessment {
  let result = makeAssessment('ALLOW', 'low', 'vm-allow-default', 'No risky pipeline detected.');

  // Group contiguous pipeline chains
  const chains: ParsedSegment[][] = [];
  let current: ParsedSegment[] = [];
  for (const seg of segments) {
    if (current.length === 0 || seg.pipeFromPrev) {
      current.push(seg);
    } else {
      chains.push(current);
      current = [seg];
    }
  }
  if (current.length > 0) chains.push(current);

  for (const chain of chains) {
    if (chain.length < 2) continue;

    let sawDownloader = false;
    let sawDecoder = false;

    for (const seg of chain) {
      const { cmd, args } = unwrapCommandWords(seg.words);
      const cmdLower = cmd.toLowerCase();

      if (sawDownloader && (SHELL_INTERPRETER_CMDS.has(cmdLower) || SCRIPT_INTERPRETER_CMDS.has(cmdLower) || cmdLower === 'eval' || cmdLower === 'xargs')) {
        result = pickHigher(
          result,
          makeAssessment(
            'HOLD',
            'high',
            'vm-hold-remote-exec',
            `Piping downloaded content directly into \`${cmdLower}\` requires human approval.`,
          ),
        );
      }

      if (sawDecoder && (SHELL_INTERPRETER_CMDS.has(cmdLower) || SCRIPT_INTERPRETER_CMDS.has(cmdLower) || cmdLower === 'eval' || cmdLower === 'xargs')) {
        result = pickHigher(
          result,
          makeAssessment(
            'HOLD',
            'high',
            'vm-hold-obfuscated-exec',
            `Piping decoded/obfuscated content directly into \`${cmdLower}\` requires human approval.`,
          ),
        );
      }

      if (DOWNLOADER_CMDS.has(cmdLower)) sawDownloader = true;
      if (isBase64DecodeSegment(cmdLower, args)) sawDecoder = true;

      // Also catch `echo 'tell application "Mail" ...' | osascript`
      if (cmdLower === 'osascript' && seg.pipeFromPrev) {
        const prevText = chain
          .slice(0, chain.indexOf(seg))
          .map((s) => s.raw)
          .join(' ');
        if (SENSITIVE_OSASCRIPT_RE.test(prevText)) {
          result = pickHigher(
            result,
            makeAssessment(
              'HOLD',
              'high',
              'vm-hold-sensitive-osascript',
              'Piping sensitive AppleScript into `osascript` requires human approval.',
            ),
          );
        }
      }
    }
  }

  return result;
}

function assessCommandInternal(
  command: string,
  cwd: string | undefined,
  depth: number,
): VmCommandRiskAssessment {
  const forkBomb = checkRawForkBomb(command);
  if (forkBomb) return forkBomb;

  const parsed = parseShellCommand(command);
  let worst = makeAssessment(
    'ALLOW',
    'low',
    'vm-allow-default',
    'Read-only or routine local VM command.',
  );

  // Evaluate pipeline combinations (e.g. `curl ... | sh`, `base64 -d | zsh`)
  worst = pickHigher(worst, assessPipelineRelationships(parsed.segments));

  // Evaluate each individual segment
  for (const seg of parsed.segments) {
    worst = pickHigher(worst, assessSegment(seg, cwd, depth));
  }

  // Recursively evaluate all extracted subshells (`$(...)`, backticks, `<(...)`, `>(...)`)
  for (const sub of parsed.subshells) {
    if (depth >= MAX_RECURSION_DEPTH) {
      worst = pickHigher(
        worst,
        makeAssessment(
          'HOLD',
          'high',
          'vm-hold-obfuscated-exec',
          'Deeply nested subshell command requires human approval.',
        ),
      );
    } else {
      worst = pickHigher(worst, assessCommandInternal(sub, cwd, depth + 1));
    }
  }

  if (parsed.unbalancedOrMalformed && worst.decision === 'ALLOW') {
    worst = makeAssessment(
      'HOLD',
      'medium',
      'vm-hold-malformed-shell',
      'Command has unbalanced quotes or subshell syntax and requires human approval.',
    );
  }

  return worst;
}

/**
 * Classifies a macOS guest VM shell command into:
 * - `DENY` (unconditionally refused: fork bombs, raw block device writes, catastrophic root/home/shared-root wipes)
 * - `HOLD` (requires human Commit Card approval in BatonPass: privilege escalation, `rm -r`/`rm -f`,
 *   disk tools, remote script pipe, outbound upload/tunnel, persistence/profile tampering,
 *   sensitive `osascript`, or any write/delete targeting `/Volumes/My Shared Files`)
 * - `ALLOW` (safe read-only and routine local dev commands)
 */
export function assessVmCommandRisk(command: string, cwd?: string): VmCommandRiskAssessment {
  if (typeof command !== 'string') {
    return makeAssessment('DENY', 'high', 'vm-deny-empty-command', 'Command must be a string.');
  }
  if (command.includes('\0')) {
    return makeAssessment(
      'DENY',
      'critical',
      'vm-deny-nul-byte',
      'Command containing NUL byte is unconditionally denied.',
    );
  }
  if (command.trim().length === 0) {
    return makeAssessment('DENY', 'high', 'vm-deny-empty-command', 'Empty command is denied.');
  }
  if (command.length > MAX_COMMAND_LENGTH) {
    return makeAssessment(
      'DENY',
      'high',
      'vm-deny-command-too-long',
      `Command exceeds maximum length of ${MAX_COMMAND_LENGTH} characters.`,
    );
  }

  return assessCommandInternal(command, cwd, 0);
}
