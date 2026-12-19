import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Activity, ChevronRight } from 'lucide-react';
import { useCodexAccountStore } from '../stores/useCodexAccountStore';
import { accountLabel } from './quickAccount';
import './GatewayPulse.css';

interface Pulse {
  running: boolean;
  active: number | null;
  accountId: string | null;
  charsPerSecond: number | null;
  cooling: number;
  pending: number;
}

export function GatewayPulse({ onOpen }: { onOpen: () => void }) {
  const [pulse, setPulse] = useState<Pulse>();
  const current = useCodexAccountStore(state => pulse?.accountId
    ? state.accounts.find(account => account.id === pulse.accountId)
    : undefined);
  const [failure, setFailure] = useState<string>();
  useEffect(() => {
    let disposed = false;
    let reading = false;
    let timer: number;
    const read = async () => {
      if (disposed || reading || document.hidden) return;
      window.clearTimeout(timer);
      reading = true;
      let next = 15_000;
      try {
        if (!await getCurrentWindow().isVisible() || disposed) return;
        const value = await invoke<Pulse>('desk_gateway_pulse');
        if (disposed) return;
        setPulse(value);
        setFailure(undefined);
        next = value.active ? 1000 : value.running ? 2500 : 10_000;
      } catch (reason) {
        if (!disposed) setFailure(String(reason));
      } finally {
        reading = false;
        if (!disposed && !document.hidden) timer = window.setTimeout(read, next);
      }
    };
    const refresh = () => { void read(); };
    refresh();
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, []);
  const status = failure ? '读取失败' : !pulse ? '读取中' : !pulse.running ? '未运行'
    : pulse.active == null ? '运行中' : pulse.active ? pulse.active + ' 进行中' : '空闲';
  return <button type="button" className="desk-pulse" onClick={onOpen} title={failure ?? (pulse?.accountId ? '最近接单的进行中请求 · 近 4 秒正文速度 · 点击打开 API 服务' : '打开 API 服务')}>
    <Activity aria-hidden="true" /><span>API 服务</span><strong>{status}</strong>
    <ChevronRight aria-hidden="true" />
    {!failure && pulse?.accountId && <small className="desk-pulse-current">
      <span>{current ? accountLabel(current) : '未识别账号'}</span>
      <b>{pulse.charsPerSecond == null ? '等待测速' : pulse.charsPerSecond + ' 字/秒'}</b>
    </small>}
    {!failure && pulse && (pulse.cooling > 0 || pulse.pending > 0) &&
      <small>满载 {pulse.cooling} · 待验证 {pulse.pending}</small>}
  </button>;
}
