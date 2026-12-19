import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { projectDeskLocale } from '../scripts/desk-assets.ts';

test('desktop resources retain shared Codex translations in every language', () => {
  const root = new URL('../src/locales/', import.meta.url);
  for (const name of readdirSync(root).filter(name => name.endsWith('.json'))) {
    const source = readFileSync(new URL(name, root), 'utf8');
    const original = JSON.parse(source);
    const projected = JSON.parse(projectDeskLocale(source));
    for (const key of ['codex', 'common', 'settings', 'accounts', 'proxy', 'acpProgress', 'acpSwitch']) {
      assert.deepEqual(projected[key], original[key], name + '/' + key);
    }
    assert.equal('antigravityTokenUsage' in projected, false);
    assert.equal('floatingCard' in projected, false);
  }
});
