import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist');
const staging = mkdtempSync(join(tmpdir(), 'dsh-feishu-pack-'));

try {
  for (const entry of ['package.json', 'README.md', 'README-ZH.md', 'src', 'config', 'examples', 'locale', 'assets']) {
    cpSync(join(root, entry), join(staging, entry), { recursive: true });
  }
  symlinkSync(join(root, 'node_modules'), join(staging, 'node_modules'), 'dir');

  const manifestPath = join(staging, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.bundleDependencies = Object.keys(manifest.dependencies ?? {});
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

  mkdirSync(dist, { recursive: true });
  execFileSync('npm', ['pack', '--pack-destination', dist], { cwd: staging, stdio: 'inherit' });
} finally {
  rmSync(staging, { recursive: true, force: true });
}
