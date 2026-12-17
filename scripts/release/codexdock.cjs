#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { buildTargetManifests } = require('./build_target_latest_json.cjs');

const repository = 'siaosqqw/CodexDock';
const { version } = require('../../package.json');
const tag = 'v' + version;
const prefix = 'CodexDock_' + version;
const universal = prefix + '_universal.dmg';
const targets = {
  'darwin-aarch64-app': 'CodexDock_aarch64.app.tar.gz',
  'darwin-x86_64-app': 'CodexDock_x64.app.tar.gz',
  'windows-x86_64-nsis': prefix + '_x64-setup.exe',
  'windows-x86_64-msi': prefix + '_x64_en-US.msi',
  'linux-x86_64-appimage': prefix + '_amd64.AppImage',
  'linux-x86_64-deb': prefix + '_amd64.deb',
  'linux-x86_64-rpm': 'CodexDock-' + version + '-1.x86_64.rpm',
};
const signed = [...Object.values(targets), 'CodexDock_universal.app.tar.gz'];
const packages = [
  ...signed, universal, prefix + '_aarch64.dmg', prefix + '_x64.dmg', prefix + '_x64-portable.zip',
];
const metadata = [...Object.keys(targets).map(t => 'latest-' + t + '.json'), 'latest.json', 'SHA256SUMS.txt'];
const assets = [...packages, ...signed.map(file => file + '.sig'), ...metadata];
const output = 'release-assets';

function checkFiles(dir, names) {
  assert.deepEqual(fs.readdirSync(dir).sort(), [...names].sort(), 'Release asset list differs from expected packages');
  for (const name of names) {
    const stat = fs.lstatSync(path.join(dir, name));
    assert(stat.isFile() && stat.size > 0, 'Missing or empty release file: ' + name);
  }
}

function section(contents, version) {
  const [history] = contents.split(/^## Cockpit Tools /m);
  const sections = history.split(/^## /m).slice(1);
  const match = sections.find(part => part.split(/\s/, 1)[0] === '[' + version + ']');
  assert(match && match.split('\n').slice(1).join('\n').trim(), 'Missing changelog for ' + version);
  return '## ' + match.trim();
}

function notes() {
  const config = require('../../src-tauri/tauri.conf.json');
  assert.equal(config.version, version);
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(config.productName, 'CodexDock');
  assert.equal(config.identifier, 'io.github.siaosqqw.codexdock');
  assert(config.plugins.updater.pubkey, 'Missing updater public key');
  assert.equal(process.env.GITHUB_REPOSITORY, repository);
  if (process.env.GITHUB_REF !== 'refs/heads/main') assert.equal(process.env.GITHUB_REF, 'refs/tags/' + tag);
  const read = file => section(fs.readFileSync(file, 'utf8'), version);
  const text = [
    'macOS 使用本地临时签名，未经 Apple 公证。Windows 安装包没有 Authenticode 签名。更新包使用 CodexDock 独立签名，下载后请核对 `SHA256SUMS.txt`。',
    'macOS builds are ad-hoc signed without Apple notarization. Windows installers have no Authenticode signature. Verify downloads using `SHA256SUMS.txt`.',
    '## 更新日志（中文）', read('CHANGELOG.zh-CN.md'), '## Changelog (English)', read('CHANGELOG.md'),
  ].join('\n\n') + '\n';
  fs.writeFileSync('release-notes.md', text);
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function checksums(dir) {
  return assets.filter(f => f !== 'SHA256SUMS.txt').sort().map(file =>
    sha256(path.join(dir, file)) + '  ' + file + '\n').join('');
}

function addDefaultTargets(platforms) {
  for (const installer of ['darwin-aarch64-app', 'darwin-x86_64-app', 'windows-x86_64-msi', 'linux-x86_64-appimage']) {
    platforms[installer.slice(0, installer.lastIndexOf('-'))] = platforms[installer];
  }
}

function manifests(dir, publishedAt) {
  const generated = buildTargetManifests({
    version, repo: repository, notesFile: 'release-notes.md', publishedAt,
    assetsDir: dir, outputDir: dir, targets: Object.keys(targets),
  });
  const platforms = {};
  for (const [index, key] of Object.keys(targets).entries()) {
    const { url, signature } = JSON.parse(fs.readFileSync(generated[index]));
    assert.equal(url, 'https://github.com/' + repository + '/releases/download/' + tag + '/' + targets[key]);
    platforms[key] = { url, signature };
  }
  addDefaultTargets(platforms);
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify({
    version, notes: fs.readFileSync('release-notes.md', 'utf8').trim(), pub_date: publishedAt, platforms,
  }, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'), checksums(dir));
}

function verifyManifests(dir) {
  const notes = fs.readFileSync('release-notes.md', 'utf8').trim();
  const combined = JSON.parse(fs.readFileSync(path.join(dir, 'latest.json')));
  const { pub_date: publishedAt } = combined;
  assert(Number.isFinite(Date.parse(publishedAt)), 'Invalid release timestamp');
  const expected = {};
  for (const [target, file] of Object.entries(targets)) {
    const url = 'https://github.com/' + repository + '/releases/download/' + tag + '/' + file;
    const signature = fs.readFileSync(path.join(dir, file + '.sig'), 'utf8').trim();
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'latest-' + target + '.json')));
    assert.deepEqual(manifest, { version, notes, pub_date: publishedAt, url, signature }, 'Wrong manifest: ' + target);
    expected[target] = { url, signature };
  }
  addDefaultTargets(expected);
  assert.deepEqual(combined, {
    version, notes, pub_date: publishedAt, platforms: expected,
  }, 'Wrong combined manifest');
}

function verify(dir, publicKey) {
  checkFiles(dir, assets);
  assert.equal(fs.readFileSync(path.join(dir, 'SHA256SUMS.txt'), 'utf8'), checksums(dir), 'Checksum mismatch');
  verifyManifests(dir);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codexdock-verify-'));
  try {
    const pub = path.join(tmp, 'key.pub');
    const sig = path.join(tmp, 'signature');
    fs.writeFileSync(pub, Buffer.from(publicKey, 'base64'));
    for (const file of signed) {
      const encoded = fs.readFileSync(path.join(dir, file + '.sig'), 'utf8');
      const decoded = Buffer.from(encoded, 'base64').toString('utf8');
      assert(decoded.split('\n')[2].endsWith('\tfile:' + file + '\tversion:' + version), 'Wrong filename or version in signature: ' + file);
      fs.writeFileSync(sig, decoded);
      execFileSync('minisign', ['-V', '-q', '-p', pub, '-x', sig, '-m', path.join(dir, file)]);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

function sign(dir) {
  checkFiles(dir, packages);
  assert(process.env.TAURI_SIGNING_PRIVATE_KEY, 'Configure the repository updater signing secret');
  const signer = require.resolve('@tauri-apps/cli/tauri.js');
  for (const file of signed) {
    execFileSync(process.execPath, [signer, 'signer', 'sign', '--app-version', version, path.join(dir, file)], { stdio: 'inherit' });
  }
}

function validateDraft(dir, uploaded) {
  assert.deepEqual(uploaded.map(asset => asset.name).sort(), [...assets].sort(), 'Incomplete GitHub draft');
  for (const { name, digest, state } of uploaded) {
    assert.equal(state, 'uploaded', 'Incomplete upload: ' + name);
    assert.equal(digest, 'sha256:' + sha256(path.join(dir, name)), 'GitHub draft checksum mismatch: ' + name);
  }
}

function cask(dir) {
  const digest = sha256(path.join(dir, universal));
  return [
    'cask "codexdock" do',
    '  version "' + version + '"',
    '  sha256 "' + digest + '"',
    '',
    '  url "https://github.com/' + repository + '/releases/download/v#{version}/CodexDock_#{version}_universal.dmg"',
    '  name "CodexDock"',
    '  desc "Desktop manager for Codex accounts, sessions and local API services"',
    '  homepage "https://github.com/' + repository + '"',
    '',
    '  auto_updates true',
    '  depends_on macos: ">= :monterey"',
    '',
    '  app "CodexDock.app"',
    'end', '',
  ].join('\n');
}

if (require.main === module) {
  switch (process.argv[2]) {
    case 'notes': notes(); break;
    case 'sign': sign(output); break;
    case 'index': manifests(output, new Date().toISOString()); break;
    case 'verify': verify(output, require('../../src-tauri/tauri.conf.json').plugins.updater.pubkey); break;
    case 'draft': validateDraft(output, JSON.parse(fs.readFileSync('uploaded.json'))); break;
    case 'targets': console.log(Object.keys(targets).join(',')); break;
    case 'cask':
      fs.mkdirSync('Casks', { recursive: true });
      fs.writeFileSync('Casks/codexdock.rb', cask(output)); break;
    default: throw new Error('Unknown release step');
  }
}

module.exports = { assets, packages, signed, targets, checkFiles, section, manifests, validateDraft, cask, checksums, sha256, verifyManifests, verify, sign };
