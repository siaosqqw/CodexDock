import {
  Blocks, BookOpen, Cable, Clock3, Globe2, KeyRound, Layers3, Settings2, Wrench, UsersRound,
} from 'lucide-react';
import type { Page } from '../types/navigation';

export const navigationGroups = [
  [
    { id: 'overview', label: '账号管理', icon: UsersRound },
    { id: 'codex-api-service', label: 'API 服务', icon: Cable },
    { id: 'instances', label: '实例与会话', icon: Layers3 },
  ],
  [
    { id: 'desk-tools', label: '工具', icon: Wrench },
    { id: 'settings', label: '设置', icon: Settings2 },
  ],
] as const;

export const accountSections = [
  { id: 'overview', label: '账号列表' },
  { id: 'quota-history', label: '额度趋势' },
  { id: 'providers', label: '模型供应商' },
] as const;
export const instanceSections = [
  { id: 'instances', label: '多实例' },
  { id: 'sessions', label: '会话管理' },
] as const;

export const tools = [
  { id: 'wakeup', label: '自动化任务', detail: '唤醒计划与执行历史', icon: Clock3 },
  { id: 'proxy-management', label: '网络代理', detail: '账号出口、代理节点和连接测试', icon: Globe2 },
  { id: 'mcp-manager', label: 'MCP 管理', detail: '查看和同步实例的 MCP 服务', icon: Blocks },
  { id: 'skills-manager', label: 'Skills 管理', detail: '管理本机及各实例的技能', icon: BookOpen },
  { id: '2fa', label: '验证码', detail: '查看本机双重验证代码', icon: KeyRound },
] as const;

export type CodexTab = typeof accountSections[number]['id'] | typeof instanceSections[number]['id'] | 'wakeup';
const links = navigationGroups.flat();
type PrimaryLink = typeof links[number]['id'];
export type DeskLink = PrimaryLink | typeof tools[number]['id'] | CodexTab;
export type DeskPage = Extract<Page, 'codex' | 'codex-api-service' | 'desk-tools' | 'proxy-management' |
  'mcp-manager' | 'skills-manager' | 'settings' | '2fa' | 'manual'>;

export function deskPage(page: string | null): DeskPage {
  switch (page) {
    case 'codex-api-service':
    case 'desk-tools':
    case 'mcp-manager':
    case 'skills-manager':
    case 'proxy-management':
    case 'settings':
    case '2fa':
    case 'manual':
      return page;
    default:
      return 'codex';
  }
}

export function restoreAccountTab(page: string | null, saved: string | null): CodexTab {
  if (page === 'codex-instances' || page === 'instances') return 'instances';
  if (page === 'wakeup') return 'wakeup';
  if (page !== 'codex') return 'overview';
  switch (saved) {
    case 'providers': case 'wakeup': case 'instances': case 'sessions': case 'quota-history':
      return saved;
    default: return 'overview';
  }
}

export function deskSection(page: DeskPage, tab: CodexTab): PrimaryLink | 'manual' {
  if (page === 'codex') {
    if (tab === 'wakeup') return 'desk-tools';
    return tab === 'instances' || tab === 'sessions' ? 'instances' : 'overview';
  }
  if (page === 'codex-api-service' || page === 'settings' || page === 'manual') return page;
  return 'desk-tools';
}

export function navigationTitle(page: DeskPage, tab: CodexTab) {
  if (page === 'manual') return '使用指南';
  const section = deskSection(page, tab);
  const tool = tools.find(item => item.id === (page === 'codex' ? tab : page));
  return tool?.label ?? links.find(item => item.id === section)?.label;
}
