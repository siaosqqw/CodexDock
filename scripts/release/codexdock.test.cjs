const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const release = require('./codexdock.cjs');
const { version } = require('../../package.json');

function fixture(t) {
  const cwd = process.cwd();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codexdock-release-'));
  t.after(() => {
    process.chdir(cwd);
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.chdir(root);
  const dir = path.join(root, 'release-assets');
  fs.mkdirSync(dir);
  for (const file of release.packages) fs.writeFileSync(path.join(dir, file), file);
  fs.writeFileSync('release-notes.md', '更新内容\nRelease notes\n');
  return dir;
}

function index(dir) {
  for (const file of release.signed) fs.writeFileSync(path.join(dir, file + '.sig'), 'fixture-' + file);
  release.manifests(dir, '2026-12-17T00:00:00.000Z');
}

test('release notes cannot fall back to a matching version of Cockpit Tools', () => {
  const archive = '## Cockpit Tools archive\n## [0.12.0] - 2026-03-10\nold';
  assert.throws(() => release.section(archive, '0.12.0'), /Missing changelog/);
  assert.equal(release.section('## [0.12.0]\nnew\n' + archive, '0.12.0'), '## [0.12.0]\nnew');
  assert.throws(() => release.section('## [0.12.0]\n\n' + archive, '0.12.0'), /Missing changelog/);
});

test('the actual workflow exports a nonempty version from package.json', t => {
  const workflow = fs.readFileSync(path.resolve(__dirname, '../../.github/workflows/release.yml'), 'utf8');
  const commands = workflow.match(/^ +version=\$\(node -p .*\n +echo "version=.*$/m)[0];
  const shell = process.platform === 'win32' ? path.join(process.env.ProgramFiles, 'Git/bin/bash.exe') : 'bash';
  const output = path.join(fixture(t), 'github-output');
  execFileSync(shell, ['-euo', 'pipefail', '-c', commands], {
    cwd: path.resolve(__dirname, '../..'),
    env: { ...process.env, GITHUB_OUTPUT: output },
    encoding: 'utf8',
  });
  assert.equal(fs.readFileSync(output, 'utf8').trim(), 'version=' + version);
});

test('every update points at its own installer and signature, including aggregate targets', t => {
  const dir = fixture(t);
  index(dir);
  release.checkFiles(dir, release.assets);
  release.verifyManifests(dir);
  const sum = fs.readFileSync(path.join(dir, 'SHA256SUMS.txt'), 'utf8');
  assert.equal(sum.trim().split('\n').length, release.assets.length - 1);
  const combined = JSON.parse(fs.readFileSync(path.join(dir, 'latest.json')));
  assert.equal(Object.keys(release.targets).length, 7);
  assert.deepEqual(combined.platforms['linux-x86_64'], combined.platforms['linux-x86_64-appimage']);
  assert.deepEqual(combined.platforms['windows-x86_64'], combined.platforms['windows-x86_64-msi']);
  const name = path.join(dir, 'latest-windows-x86_64-msi.json');
  const msi = JSON.parse(fs.readFileSync(name));
  fs.writeFileSync(name, JSON.stringify({ ...msi, signature: combined.platforms['windows-x86_64-nsis'].signature }));
  assert.throws(() => release.verifyManifests(dir), /Wrong manifest/);
  fs.writeFileSync(name, JSON.stringify(msi));
  combined.platforms['linux-x86_64'].url = 'https://example.invalid/test';
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify(combined));
  assert.throws(() => release.verifyManifests(dir), /Wrong combined manifest/);
});

test('draft requires the complete set of GitHub digests and the Cask uses the Universal DMG', t => {
  const dir = fixture(t);
  index(dir);
  const list = release.assets.map(name => ({
    name, state: 'uploaded', digest: 'sha256:' + release.sha256(path.join(dir, name)),
  }));
  release.validateDraft(dir, list);
  assert.throws(() => release.validateDraft(dir, list.slice(1)), /Incomplete GitHub draft/);
  list[0].digest = list[1].digest;
  assert.throws(() => release.validateDraft(dir, list), /checksum mismatch/);
  const universal = list.find(asset => asset.name.endsWith('_universal.dmg'));
  const formula = release.cask(dir);
  assert(formula.includes('sha256 "' + universal.digest.slice(7) + '"'));
  assert(formula.includes('https://github.com/siaosqqw/CodexDock/releases/download/v#{version}/CodexDock_#{version}_universal.dmg'));
});

test('release refuses an unexpected attachment or a damaged installer before publication', t => {
  const dir = fixture(t);
  index(dir);
  fs.writeFileSync(path.join(dir, 'extra.zip'), 'unexpected');
  assert.throws(() => release.checkFiles(dir, release.assets), /asset list/);
  fs.unlinkSync(path.join(dir, 'extra.zip'));
  fs.appendFileSync(path.join(dir, release.signed[0]), 'unexpected');
  assert.throws(() => release.verify(dir, ''), /Checksum mismatch/);
});
