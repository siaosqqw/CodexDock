import { ChevronRight, PanelsTopLeft } from 'lucide-react';
import { tools, type DeskLink } from './navigation';

export function DeskTools({ select, displayFloating }: {
  select: (target: DeskLink) => void;
  displayFloating: () => void;
}) {
  return <section className="desk-tool-list" aria-label="工具">
    {tools.map(({ id, label, detail, icon: Icon }) => (
      <button key={id} type="button" onClick={() => select(id)}>
        <Icon /><span><strong>{label}</strong><small>{detail}</small></span><ChevronRight />
      </button>
    ))}
    <button type="button" onClick={displayFloating}>
      <PanelsTopLeft /><span><strong>悬浮窗</strong><small>查看实时接单、出字速度和额度</small></span><ChevronRight />
    </button>
  </section>;
}
