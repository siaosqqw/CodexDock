import { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import { Archive, FolderOpen } from 'lucide-react';
import './DeskRequestArchive.css';

interface Receipt { path: string; rows: number }

export function DeskRequestArchive() {
  const [expanded, setExpanded] = useState(false);
  const [period, setPeriod] = useState(7);
  const [saving, setSaving] = useState(false);
  const [receipt, setReceipt] = useState<Receipt>();
  const [error, setError] = useState<string>();
  const save = async () => {
    setSaving(true);
    setError(undefined);
    setReceipt(undefined);
    try {
      const directory = await open({ directory: true, title: '选择脱敏日志的保存目录' });
      if (directory == null) return;
      setReceipt(await invoke<Receipt>('desk_archive_requests', { directory, days: period }));
    } catch (reason) {
      setError(String(reason));
    } finally {
      setSaving(false);
    }
  };
  return <>
    <button className="btn btn-secondary btn-sm" type="button" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}><Archive size={14} />脱敏归档</button>
    {expanded && <section className="desk-archive" aria-label="脱敏归档">
      <div>
        <strong>全部请求 · 不应用当前列表筛选</strong>
        <p>只保留时间、结果、状态码、耗时和 Token 数。导出为压缩 JSONL，原日志会保留。</p>
      </div>
      <select aria-label="归档范围" value={period} disabled={saving} onChange={event => {
        setPeriod(Number(event.target.value));
        setReceipt(undefined);
        setError(undefined);
      }}>
        <option value={1}>最近 24 小时</option><option value={7}>最近 7 天</option><option value={30}>最近 30 天</option>
      </select>
      <button className="btn btn-primary btn-sm" type="button" disabled={saving} onClick={save}>
        {saving ? '正在归档…' : '选择目录并导出'}
      </button>
      {receipt && <button type="button" className="btn btn-secondary btn-sm"
        onClick={() => revealItemInDir(receipt.path).catch(reason => setError(String(reason)))}>
        <FolderOpen size={14} /><span role="status">已导出 {receipt.rows.toLocaleString()} 条</span> · 定位文件
      </button>}
      {error && <p role="alert">{error}</p>}
    </section>}
  </>;
}
