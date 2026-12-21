import assert from 'node:assert/strict';
import test from 'node:test';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { checkForUpdate, installUpdate, useUpdateCheck } from './onlineUpdate';

test.beforeEach(() => {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { crypto: globalThis.crypto } });
  useUpdateCheck.setState({ status: 'idle' }, true);
});
test.afterEach(() => {
  clearMocks();
  Reflect.deleteProperty(globalThis, 'window');
});

test('启动检查可被联网策略跳过，手动检查仍可用，缺少清单不会显示已是最新版', async () => {
  const manual = { status: 'manual', reason: '暂时无法获取更新清单' };
  mockIPC((command, args) => {
    assert.equal(command, 'desk_check_update');
    assert.ok(args && 'automatic' in args);
    return args.automatic ? null : manual;
  });
  await checkForUpdate(true);
  assert.equal(useUpdateCheck.getState().status, 'idle');
  await checkForUpdate(false);
  assert.deepEqual(useUpdateCheck.getState(), manual);
});

test('便携版检查结果保留手动更新类型', async () => {
  mockIPC(command => {
    assert.equal(command, 'desk_check_update');
    return { status: 'manual', kind: 'portable', reason: '当前是 Windows 便携版，请下载新版 ZIP 并替换原目录' };
  });
  await checkForUpdate(false);
  assert.deepEqual(useUpdateCheck.getState(), {
    status: 'manual',
    kind: 'portable',
    reason: '当前是 Windows 便携版，请下载新版 ZIP 并替换原目录',
  });
});

test('启动时仅检查一次，不下载更新，重新检查时释放旧记录', async () => {
  const calls: string[] = [];
  mockIPC((command, args) => {
    calls.push(command);
    if (command === 'plugin:resources|close') {
      assert.deepEqual(args, { rid: 12 });
      return;
    }
    assert.equal(command, 'desk_check_update');
    return { status: 'available', rid: 12, version: '0.12.1', notes: '更新说明' };
  });
  await Promise.all([checkForUpdate(true), checkForUpdate(true)]);
  await checkForUpdate(true);
  assert.equal(useUpdateCheck.getState().status, 'available');
  assert.deepEqual(calls, ['desk_check_update']);
  await checkForUpdate(false);
  assert.deepEqual(calls, ['desk_check_update', 'plugin:resources|close', 'desk_check_update']);
});

test('签名不通过时不进入安装流程', async () => {
  const calls: string[] = [];
  mockIPC(command => {
    calls.push(command);
    throw new Error('更新包签名验证失败');
  });
  await assert.rejects(installUpdate(12, new AbortController().signal, () => {}), /签名验证失败/);
  assert.deepEqual(calls, ['desk_download_update']);
});

test('对话或结果仍在发送时只等待，取消后释放已验证的包', async () => {
  for (const activeTurns of [1, 0]) {
    const controller = new AbortController();
    const calls: string[] = [];
    mockIPC((command, args) => {
      calls.push(command);
      if (command === 'desk_download_update') return 34;
      if (command === 'desk_version_busy') return { busy: true, running: true, activeTurns };
      assert.equal(command, 'plugin:resources|close');
      assert.deepEqual(args, { rid: 34 });
    });
    await installUpdate(12, controller.signal, progress => {
      if (progress.status === 'waiting') controller.abort();
    });
    assert.deepEqual(calls, ['desk_download_update', 'desk_version_busy', 'plugin:resources|close']);
  }
});

test('离开页面时尚未返回的空闲检查不能触发安装', async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  mockIPC(command => {
    calls.push(command);
    if (command === 'desk_download_update') return 34;
    if (command === 'desk_version_busy') {
      controller.abort();
      return { busy: false, running: true, activeTurns: 0 };
    }
    assert.equal(command, 'plugin:resources|close');
  });
  await installUpdate(12, controller.signal, () => {});
  assert.deepEqual(calls, ['desk_download_update', 'desk_version_busy', 'plugin:resources|close']);
});

test('预览后有新请求时等待再次空闲，复用同一已验签包且仅重启一次', async () => {
  let attempts = 0;
  const calls: string[] = [];
  const progress: string[] = [];
  mockIPC((command, args) => {
    calls.push(command);
    if (command === 'desk_download_update') return 34;
    if (command === 'desk_version_busy') return { busy: false, running: true, activeTurns: 0 };
    assert.deepEqual(args, { rid: 34 });
    if (command === 'desk_install_update') return ++attempts === 2;
    assert.equal(command, 'plugin:resources|close');
  });
  await installUpdate(12, new AbortController().signal, event => progress.push(event.status));
  assert.deepEqual(progress, ['downloading', 'installing', 'waiting', 'installing', 'restarting']);
  assert.deepEqual(calls, [
    'desk_download_update', 'desk_version_busy', 'desk_install_update',
    'desk_version_busy', 'desk_install_update', 'plugin:resources|close',
  ]);
});
