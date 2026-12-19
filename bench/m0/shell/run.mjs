#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

function resolveElectronFromNodeModules() {
  try {
    const resolved = require('electron');
    if (typeof resolved === 'string' && resolved) return resolved;
  } catch {
    // Fall back to monorepo root node_modules
  }
  return path.resolve(
    __dirname,
    '../../../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
  );
}

const electronBin = process.env.ELECTRON_BIN || resolveElectronFromNodeModules();

if (!fs.existsSync(electronBin)) {
  console.error(`Electron binary not found: ${electronBin}`);
  process.exit(1);
}

const outDir = path.join(__dirname, 'results');
fs.mkdirSync(outDir, { recursive: true });

const which = process.argv.slice(2).length ? process.argv.slice(2) : ['1', '2', '3'];

function runOne(exp) {
  return new Promise((resolve, reject) => {
    const outPath = path.join(outDir, `exp${exp}.json`);
    const t0 = Date.now();
    const proc = spawn(electronBin, [__dirname, `--exp=${exp}`, `--out=${outPath}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`exp${exp} launcher timeout (135s)`));
    }, 135000);
    proc.on('close', (code) => {
      clearTimeout(timer);
      const dur = ((Date.now() - t0) / 1000).toFixed(1);
      // Filter noisy benign Electron menu warning
      const errClean = stderr
        .split('\n')
        .filter((l) => l && !l.includes('WeakPtrToElectronMenuModelAsNSObject'))
        .join('\n');
      if (code !== 0) {
        reject(new Error(`exp${exp} exited ${code} (${dur}s)\n${errClean}\n${stdout}`));
      } else {
        const result = JSON.parse(fs.readFileSync(outPath, 'utf8'));
        console.log(`[ok] exp${exp} finished in ${dur}s -> ${outPath}`);
        if (errClean) console.log(`[stderr exp${exp}]:\n${errClean}`);
        resolve(result);
      }
    });
  });
}

(async () => {
  const combined = {};
  let failed = 0;
  for (const exp of which) {
    try {
      combined[`exp${exp}`] = await runOne(exp);
    } catch (e) {
      failed++;
      console.error(`[FAIL exp${exp}]:\n${e.message || e}`);
      combined[`exp${exp}`] = { error: e.message || String(e) };
    }
  }
  const summaryPath = path.join(outDir, 'all.json');
  fs.writeFileSync(summaryPath, JSON.stringify(combined, null, 2));
  console.log(`\nDONE (failed=${failed}) -> ${summaryPath}`);
  if (failed > 0) process.exit(1);
})();
