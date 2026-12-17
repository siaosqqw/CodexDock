const assert = require('node:assert/strict');
const { test } = require('node:test');
const { compare, summary } = require('./codex-upstream.cjs');

const base = '3b8ad24d63a8f141fc6739b007a1ac663453a84b';
const reviewed = 'd28f49ecc2b7bcc1d876129cc91e0962b2906c79';
const refs = {
  'refs/tags/v1.6.1^{commit}': base,
  'refs/tags/v1.6.2^{commit}': reviewed,
  'refs/tags/v1.6.3^{commit}': 'f'.repeat(40),
};

test('a later edit to a previously synced file is reviewed again', () => {
  const synced = 'src-tauri/src/modules/codex_thread_sync.rs';
  const pending = 'src/pages/useCodexAccountsController.tsx';
  const git = (cmd, ...args) => {
    if (cmd === 'rev-parse') return refs[args.at(-1)];
    assert.equal(cmd, 'diff');
    return args.includes(base)
      ? [pending, synced, 'src/pages/OtherPage.tsx', 'docs/codex.md', ''].join('\0')
      : [synced, 'tests/codex-<example>.ts', ''].join('\0');
  };
  const report = compare(git, 'v1.6.3');
  assert.deepEqual(report.pending, [pending]);
  assert.deepEqual(report.changed, [synced, 'tests/codex-<example>.ts']);
  assert.match(summary(report), /codex-&lt;example&gt;/);
});

test('a moved upstream baseline or unexpected release name stops comparison', () => {
  assert.throws(() => compare(() => 'b'.repeat(40), 'v1.6.2'), /基准标签/);
  assert.throws(() => compare(() => assert.fail(), 'nightly'), /标签格式/);
});
