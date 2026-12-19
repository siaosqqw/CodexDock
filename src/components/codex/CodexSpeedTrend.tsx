import { useMemo, useState } from 'react';
import { formatOutputSpeed } from '../../utils/codexOutputSpeed';
import { speedTrend, type InsightSnapshot } from './codexRequestInsightsStats';

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

export function CodexSpeedTrend({ snapshot, time }: {
  snapshot: InsightSnapshot;
  time: (ms: number) => string;
}) {
  const [hours, setHours] = useState<1 | 24>(1);
  const [metric, setMetric] = useState<'p50' | 'speed'>('p50');
  const [selected, setSelected] = useState<number>();
  const buckets = useMemo(() => speedTrend(snapshot.samples, snapshot.checkedAt, hours), [snapshot, hours]);
  const last = buckets.reduce((index, bucket, i) => bucket[metric] === null ? index : i, -1);
  const active = buckets[selected ?? last];
  const max = Math.max(...buckets.map(bucket => bucket[metric] ?? 0));
  const valueText = (value: number | null) => value == null ? '无样本'
    : metric === 'p50' ? time(value) : formatOutputSpeed(value) + ' tok/s';
  const describe = (bucket: typeof buckets[number]) => {
    const n = metric === 'p50' ? bucket.timingCount : bucket.speedCount;
    return clock.format(bucket.start) + '–' + clock.format(bucket.end) + ' · ' + valueText(bucket[metric]) + (n ? ' · ' + n + ' 条' : '');
  };
  return <section className="desk-speed-trend" aria-label="速度趋势">
    <div className="desk-insights-controls">
      <div><strong>速度趋势</strong>
        <button type="button" aria-pressed={metric === 'p50'} onClick={() => { setMetric('p50'); setSelected(undefined); }}>首字 P50</button>
        <button type="button" aria-pressed={metric === 'speed'} onClick={() => { setMetric('speed'); setSelected(undefined); }}>生成速度</button>
      </div>
      <div>{([1, 24] as const).map(n => <button type="button" key={n} aria-pressed={hours === n}
        onClick={() => { setHours(n); setSelected(undefined); }}>近 {n} 小时</button>)}</div>
    </div>
    {last < 0 ? <p>近 {hours} 小时暂无可用的{metric === 'p50' ? '首字' : '生成速度'}样本。</p> : <>
      <div className="desk-speed-bars">
        {buckets.map((bucket, i) => {
          const value = bucket[metric];
          return <button key={i} type="button" aria-label={describe(bucket)} title={describe(bucket)}
            aria-pressed={i === (selected ?? last)} onClick={() => setSelected(i)} onFocus={() => setSelected(i)}>
            {value !== null && <span style={{ height: (max ? 100 * value / max : 0) + '%' }} />}
          </button>;
        })}
      </div>
      <div className="desk-speed-scale">
        <span>{hours} 小时前</span>
        <strong aria-live="polite">{describe(active)}</strong>
        <span>现在</span>
      </div>
    </>}
    <p>每格 {hours === 1 ? '5 分钟' : '2 小时'}，空白表示缺少有效样本。{snapshot.limited && '仅覆盖最近 1,000 条日志。'}</p>
  </section>;
}
