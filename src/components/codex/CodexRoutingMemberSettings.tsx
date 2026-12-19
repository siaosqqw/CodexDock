import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown } from 'lucide-react';
import type { CodexApiServiceViewProps } from '../../pages/CodexApiServiceView';
import type { CodexAccount } from '../../types/codex';
import type { CodexLocalAccessCollection } from '../../types/codexLocalAccess';
import { isGrokApiKeyAccount, type GrokAccount } from '../../types/grok';
import { listGrokAccounts } from '../../services/grokService';
import { buildGrokAccountPresentation } from '../../presentation/platformAccountPresentation';
import { resolveCodexMemberImagePolicy } from '../../utils/codexLocalAccessAccounts';
import { SingleSelectDropdown } from '../SingleSelectDropdown';
import { CodexMemberImagePolicy } from './CodexMemberImagePolicy';
import { resolveAccountUsagePriority } from './codexLocalAccessModalModel';

type Props = Pick<CodexApiServiceViewProps, 'memberAccounts' | 'accountDisplayNames' | 'maskAccountText' | 'busy'
  | 'handleAddGrokMemberToApiService' | 'handleSaveRoutingMember'> & { collection: CodexLocalAccessCollection };

function MemberRule({ account, collection, busy, handleSaveRoutingMember }: Pick<Props,
  'collection' | 'busy' | 'handleSaveRoutingMember'> & { account: CodexAccount }) {
  const official = Boolean(collection.officialAccountBindings?.[account.id]);
  const rule = collection.customRoutingRules.find(item => item.accountId === account.id);
  const savedPriority = resolveAccountUsagePriority(rule);
  const savedImage = resolveCodexMemberImagePolicy(account, collection.imageGenerationAccountPolicies[account.id], official);
  const [priority, setPriority] = useState(savedPriority);
  const [image, setImage] = useState(savedImage);
  return <>
    <label>使用优先级
      <SingleSelectDropdown value={priority} ariaLabel="默认池使用优先级" disabled={busy}
        options={[{ value: 'highest', label: '优先' }, { value: 'normal', label: '正常' }, { value: 'lowest', label: '备用' }]}
        onChange={value => {
          if (value === 'highest' || value === 'normal' || value === 'lowest') setPriority(value);
        }} />
    </label>
    <label>图片生成
      <CodexMemberImagePolicy account={account} official={official} disabled={busy} value={image} onChange={setImage} />
    </label>
    <button type="button" className="btn btn-secondary btn-sm" disabled={busy || (priority === savedPriority && image === savedImage)}
      onClick={() => void handleSaveRoutingMember(account.id, priority, image)}>保存账号规则</button>
  </>;
}

function GrokSource({ busy, memberAccounts, maskAccountText, handleAddGrokMemberToApiService }: Props) {
  const { t } = useTranslation();
  const [accounts, setAccounts] = useState<GrokAccount[]>();
  const [error, setError] = useState<string>();
  const [selected, setSelected] = useState('');
  useEffect(() => {
    let active = true;
    void listGrokAccounts().then(
      list => { if (active) setAccounts(list.filter(account => !isGrokApiKeyAccount(account))); },
      reason => { if (active) setError(String(reason)); },
    );
    return () => { active = false; };
  }, []);
  if (error) return <p role="alert">读取 Grok 来源失败，{error}</p>;
  if (!accounts) return <p role="status">正在读取本机的 Grok 来源…</p>;
  const joined = new Set(memberAccounts.map(account => account.upstream_grok_account_id?.trim()));
  const options = accounts.filter(account => !joined.has(account.id))
    .map(account => ({ value: account.id, label: maskAccountText(buildGrokAccountPresentation(account, t).displayName) }));
  if (!options.length) return <p>暂无未接入的 Grok 订阅账号。</p>;
  const id = options.some(option => option.value === selected) ? selected : '';
  return <div className="dock-routing-fields">
    <SingleSelectDropdown ariaLabel="已登录的 Grok 来源" placeholder="选择已登录的 Grok 来源"
      disabled={busy} options={options} value={id} onChange={setSelected} />
    <button type="button" className="btn btn-secondary btn-sm" disabled={busy || !id}
      onClick={() => void handleAddGrokMemberToApiService(id)}>接入默认池</button>
  </div>;
}

export function CodexRoutingMemberSettings(props: Props) {
  const { collection, memberAccounts, busy, maskAccountText, accountDisplayNames } = props;
  const [selected, setSelected] = useState('');
  const [showGrok, setShowGrok] = useState(false);
  const options = useMemo(() => memberAccounts.map(account => ({
    value: account.id, label: maskAccountText(accountDisplayNames.get(account.id) ?? account.email),
  })), [accountDisplayNames, maskAccountText, memberAccounts]);
  const account = memberAccounts.find(item => item.id === selected);
  return <section className="codex-api-service-panel dock-routing-members">
    <h2>账号调度规则</h2>
    <p>优先账号可用时先使用，其他账号均不可用时才使用备用账号。单独设置的 Key 仍按各自规则调度。</p>
    <div className="dock-routing-fields">
      <label>默认池账号
        <SingleSelectDropdown ariaLabel="选择默认池账号" placeholder={options.length ? '选择账号' : '默认池为空'}
          disabled={busy || !options.length} value={account?.id ?? ''} options={options} onChange={setSelected}
          search={{ label: '搜索账号', emptyLabel: '没有匹配的账号' }} />
      </label>
      {account && <MemberRule key={account.id + ':' + collection.updatedAt} account={account} {...props} />}
    </div>
    <details className="dock-api-fold" onToggle={event => setShowGrok(event.currentTarget.open)}>
      <summary>Grok 订阅来源<ChevronDown size={15} /></summary>
      {showGrok && <GrokSource {...props} />}
    </details>
  </section>;
}
