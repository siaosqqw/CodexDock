import assert from 'node:assert/strict';
import test from 'node:test';
import { consumeAccountRecoveryResult, summarizeAccountPoolHealth } from '../components/codex/codexLocalAccessModalModel';
import type { CodexAccount } from '../types/codex';
import type { CodexLocalAccessAccountHealth, CodexLocalAccessCollection } from '../types/codexLocalAccess';
import { buildCodexApiServiceAccountView, isOfficialCodexAccount } from './codexApiServiceAccountView';

const collection = {
  accountIds: ['codex-official', 'antigravity-oauth:legacy', 'workbuddy-oauth:legacy'],
  gatewayMode: 'native',
} as CodexLocalAccessCollection;

function account(id: string, apiCredentialKind?: string): CodexAccount {
  return { id, api_credential_kind: apiCredentialKind } as unknown as CodexAccount;
}

function health(accountId: string, cooling = false): CodexLocalAccessAccountHealth {
  return {
    accountId, email: '', available: !cooling, consecutiveFailures: 0,
    lastSuccessAt: null, lastFailureAt: null, lastFailureStatus: null,
    lastFailureCategory: null, lastFailureMessage: null,
    imageGenerationStatus: 'unknown', imageGenerationCheckedAt: null,
    schedulerAvailable: null, schedulerReason: null, schedulerNextRetryAt: null,
    cooldowns: cooling ? [{ modelId: 'codex', nextRetryAt: 100, remainingMs: 100, reason: 'quota' }] : [],
  };
}

test('Codex API service view keeps official accounts and hides third-party ACP records', () => {
  const view = buildCodexApiServiceAccountView([
    account('codex-official'),
    account('antigravity-oauth:legacy'),
    account('workbuddy-oauth:legacy', 'workbuddy_acp'),
  ], collection, {
    antigravityAccounts: [], workbuddyAccounts: [], antigravityChecked: true, workbuddyChecked: true,
  });
  assert.deepEqual(view.memberAccounts.map(({ id }) => id), ['codex-official']);
  assert.deepEqual(view.healthAccounts.map(({ id }) => id), ['codex-official']);
  assert.equal(view.hasAcpMembers, false);
  assert.deepEqual([...view.unconfirmedAccountIds], []);
});

test('official account predicate rejects ACP credentials and source IDs', () => {
  assert.equal(isOfficialCodexAccount(account('codex-official')), true);
  assert.equal(isOfficialCodexAccount(account('antigravity-oauth:legacy')), false);
  assert.equal(isOfficialCodexAccount(account('workbuddy-oauth:legacy')), false);
  assert.equal(isOfficialCodexAccount(account('local-acp', 'antigravity_acp')), false);
});

test('official account health remains available to the normal pool summary', () => {
  const view = buildCodexApiServiceAccountView([account('codex-official')], collection, {
    antigravityAccounts: [], workbuddyAccounts: [], antigravityChecked: true, workbuddyChecked: true,
  });
  const state = { accountHealth: [health('codex-official', true)], accountPoolHealth: [] };
  const summary = summarizeAccountPoolHealth(view.healthAccounts, ['codex-official'], state, view.unconfirmedAccountIds);
  assert.equal(summary.available, 0);
  assert.equal(summary.cooldown, 1);
  assert.equal(summary.missing, 0);
});

test('recovery reports only failed IDs from the submitted batch and clears handled IDs', () => {
  const waiting = new Map([['a', 'A***'], ['b', 'B***'], ['c', 'C***']]);
  const result = { accountIds: ['a', 'b', 'd'], errors: { a: 'CODEX_ACCOUNT_NOT_FOUND', d: 'unrelated' } };
  assert.deepEqual(consumeAccountRecoveryResult(waiting, result), [{ name: 'A***', error: 'CODEX_ACCOUNT_NOT_FOUND' }]);
  assert.deepEqual([...waiting.keys()], ['c']);
  assert.deepEqual(consumeAccountRecoveryResult(waiting, result), []);
  assert.deepEqual(consumeAccountRecoveryResult(waiting, { accountIds: ['c'], errors: {} }), []);
  assert.equal(waiting.size, 0);
});
