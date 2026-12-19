import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from 'vite';

// The desktop app has its own floating card and no multi-platform landing page.
// Keep shared provider, model and proxy strings for the Codex editors.
const unusedSections = [
  'antigravityTokenUsage', 'codebuddyCli', 'workbuddyAi', 'floatingCard', 'sponsors', 'announcement',
];

export function projectDeskLocale(source: string): string {
  const locale: Record<string, unknown> = JSON.parse(source);
  for (const section of unusedSections) delete locale[section];
  return JSON.stringify(locale);
}

export function deskAssets(root: string): Plugin {
  const locales = root.replace(/\\/g, '/') + '/src/locales/';
  return {
    name: 'codex-desk-assets',
    enforce: 'pre',
    apply: 'build',
    transform(source, id) {
      if (id.replace(/\\/g, '/').startsWith(locales) && id.endsWith('.json')) {
        return { code: projectDeskLocale(source), map: null };
      }
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'desk.svg', source: readFileSync(join(root, 'public/desk.svg')) });
    },
  };
}
