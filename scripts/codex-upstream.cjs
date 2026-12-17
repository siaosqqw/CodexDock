#!/usr/bin/env node
// Compare trees in a bare repository. Never check out or execute upstream code.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const repo = 'jlcodes99/cockpit-tools';
const url = 'https://github.com/' + repo;
const base = '3b8ad24d63a8f141fc6739b007a1ac663453a84b'; // v1.6.1
const reviewed = 'd28f49ecc2b7bcc1d876129cc91e0962b2906c79'; // v1.6.2
const synced = new Set([
  'src-tauri/src/modules/codex_thread_sync.rs',
  'src-tauri/src/modules/codex_thread_sync_tests.rs',
  'src-tauri/src/modules/codex_session_rollout_reader.rs',
  'src/components/codex/CodexProxySetupGuide.tsx',
  'src/components/codex/CodexProxySetupGuide.test.ts',
]);

function relevant(file) {
  return /^(?:src|src-tauri\/src|tests|scripts|crates)\//.test(file) && /codex/i.test(file);
}

function compare(git, tag) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error('上游正式版标签格式异常');
  const resolve = ref => git('rev-parse', '--verify', 'refs/tags/' + ref + '^{commit}').trim();
  if (resolve('v1.6.1') !== base || resolve('v1.6.2') !== reviewed) {
    throw new Error('上游基准标签的提交已改变，请人工核对');
  }
  const head = resolve(tag);
  const paths = (from, to) => git('diff', '--no-renames', '--name-only', '-z', from, to, '--')
    .split('\0').filter(relevant);
  const pending = paths(base, reviewed).filter(file => !synced.has(file));
  const changed = paths(reviewed, head);
  return { tag, base, reviewed, head, pending, changed };
}

function summary(report) {
  const link = (from, to) => url + '/compare/' + from + '...' + to;
  const lines = [
    '## Cockpit Tools · ' + report.tag,
    '[查看 v1.6.2 之后的差异](' + link(reviewed, report.head) + ') · ' + report.changed.length + ' 个 Codex 相关文件变动。',
    '[查看 v1.6.1 → v1.6.2](' + link(base, reviewed) + ') · ' + report.pending.length + ' 个候选文件未纳入上次精选同步。',
    '仅筛选路径含 Codex 的代码和测试。共用模块及翻译需另行核对。完整路径见附件。',
  ];
  for (const file of report.changed.slice(0, 60)) {
    lines.push('- <code>' + file.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\r\n]/g, ' ') + '</code>');
  }
  return lines.join('\n') + '\n';
}

if (require.main === module) {
  const tag = execFileSync('gh', ['api', 'repos/' + repo + '/releases/latest', '--jq', '.tag_name'], { encoding: 'utf8' }).trim();
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error('上游正式版标签格式异常');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexdock-upstream-'));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  try {
    git('init', '--bare', '-q');
    const refs = [...new Set(['v1.6.1', 'v1.6.2', tag])].map(t => 'refs/tags/' + t + ':refs/tags/' + t);
    git('fetch', '--quiet', '--no-tags', '--depth=1', '--filter=blob:none', url + '.git', ...refs);
    const report = compare(git, tag);
    if (process.argv[2] === '--patch') {
      const files = process.argv.slice(3);
      const candidates = new Set([...report.changed, ...report.pending]);
      if (!files.length || files.some(file => !candidates.has(file))) {
        throw new Error('仅可为报告内的候选文件生成补丁');
      }
      for (const file of files) {
        const from = synced.has(file) || !report.pending.includes(file) ? reviewed : base;
        process.stdout.write(git('--literal-pathspecs', 'diff', '--no-ext-diff', '--no-renames', from, report.head, '--', file));
      }
    } else {
      if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary(report));
      console.log(JSON.stringify(report, null, 2));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { compare, summary };
