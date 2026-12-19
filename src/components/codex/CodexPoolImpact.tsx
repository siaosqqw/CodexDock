import type { CodexLocalAccessCollection } from '../../types/codexLocalAccess';
import { poolImpact, type PoolChange } from './codexPoolInsightsModel';
import './CodexPoolInsights.css';

export function CodexPoolImpact(props: PoolChange & {
  collection: CodexLocalAccessCollection; ids: string[];
  mask: (value: string) => string; names: string[]; modelIds?: string[];
}) {
  const { collection, ids, action, mask, poolId, names, modelIds } = props;
  const impact = poolImpact(collection, ids, props);
  const verb = { pause: '暂停', resume: '恢复', remove: '移除' }[action];
  return <section className="dock-pool-impact" aria-label={verb + '影响预览'}>
    <strong>{verb} {ids.length} 个成员 · 涉及 {impact.keys.length} 个 Key</strong>
    <p>{names.map(mask).join('、')}</p>
    <ul>{impact.keys.map(key => <li key={key.id}>
      <b>{mask(key.label)}{!key.enabled && '（已停用）'}</b>
      <span>{key.prefix && '前缀 ' + key.prefix + ' · '}{key.models.join('、')}
        {!!key.exclusions.length && ' · 排除 ' + key.exclusions.join('、')}</span>
      {key.empty && <strong>普通范围将无未暂停成员</strong>}
      {key.namedRetained && <span>命名池授权仍保留</span>}
      {key.directRetained && <span>专用模型路由仍保留</span>}
      {key.independent && <span>独立 ACP 启动配置不受影响</span>}
    </li>)}</ul>
    {modelIds?.length && impact.keys.some(key => key.models.includes('全部允许的模型')) ?
      <details><summary>查看服务模型目录（{modelIds.length}）</summary>
        <p>{modelIds.join('、')}</p>
        <p>实际范围还受各账号的模型权限和禁用规则限制。</p>
      </details> : null}
    {!!impact.imageModels.length && <p>图片转发 · {impact.imageModels.join('、')}</p>}
    {!!impact.memberLimits.length && <p>所选成员各自还有限制，涉及 {impact.memberLimits.join('、')}</p>}
    <p>{action === 'remove' ? poolId ? '仅调整此命名池及关联 Key。' : '只从服务移除，本机账号保留。命名池与专用模型路由可独立授权。'
      : action === 'pause' ? '暂停后共享调度避开这些成员，原有授权、优先级和满载状态保留。'
      : '仅解除手动暂停，额度、满载与授权限制仍然生效。'} 按本次选择和现有路由预览。</p>
  </section>;
}
