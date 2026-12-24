// @vitest-environment happy-dom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { isValidReplacePattern } from '@/components/legado/rules/replaceRules';
import GroupManageDialog from '@/components/legado/sources/GroupManageDialog';
import ReplaceGroupManageDialog from '@/components/legado/rules/ReplaceGroupManageDialog';
import RuleSubEditDialog from '@/components/legado/rules/RuleSubEditDialog';
import ImportPreviewDialog from '@/components/legado/ImportPreviewDialog';
import SourceLoginDialog from '@/components/legado/SourceLoginDialog';
import RuleSubPage from '@/app/sources/subs/page';
import ReplaceRulePage from '@/app/sources/replace/page';
import { DropdownProvider } from '@/context/DropdownContext';

const mocks = vi.hoisted(() => ({
  listLegadoSourceGroups: vi.fn(),
  renameLegadoSourceGroup: vi.fn(),
  removeLegadoSourceGroup: vi.fn(),
  listReplaceRuleGroups: vi.fn(),
  renameReplaceRuleGroup: vi.fn(),
  removeReplaceRuleGroup: vi.fn(),
  batchReplaceRules: vi.fn(),
  deleteReplaceRule: vi.fn(),
  listReplaceRules: vi.fn(),
  exportSelectedReplaceRules: vi.fn(),
  upsertRuleSub: vi.fn(),
  listRuleSubs: vi.fn(),
  refreshRuleSub: vi.fn(),
  deleteRuleSub: vi.fn(),
  batchLegadoSources: vi.fn(),
  listLegadoSourcesSummary: vi.fn(),
  previewLegadoSourceImport: vi.fn(),
  commitLegadoSourceImport: vi.fn(),
  getLegadoLoginUI: vi.fn(),
  runLegadoLoginAction: vi.fn(),
  toasts: [] as Array<{ type: string; message: string }>,
}));

const translate = (key: string, opts?: Record<string, string | number>) =>
  opts ? key.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(opts[name] ?? '')) : key;

vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => translate }));
vi.mock('@/hooks/useAppRouter', () => ({
  useAppRouter: () => ({ push: vi.fn(), back: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: {}, appService: { saveFile: vi.fn(async () => true) } }),
}));
vi.mock('@/utils/event', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/event')>();
  return {
    ...actual,
    eventDispatcher: {
      on: vi.fn(),
      off: vi.fn(),
      onSync: vi.fn(),
      offSync: vi.fn(),
      dispatch: vi.fn((name: string, payload: { type: string; message: string }) => {
        if (name === 'toast') mocks.toasts.push(payload);
      }),
    },
  };
});
vi.mock('@/components/Dialog', () => ({
  __esModule: true,
  default: ({
    children,
    isOpen,
    title,
  }: {
    children: React.ReactNode;
    isOpen: boolean;
    title?: string;
  }) =>
    isOpen ? (
      <div role='dialog' aria-label={title}>
        {children}
      </div>
    ) : null,
}));
vi.mock('@/services/bookroom/discoverApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/bookroom/discoverApi')>()),
  listLegadoSourceGroups: (...a: unknown[]) => mocks.listLegadoSourceGroups(...a),
  renameLegadoSourceGroup: (...a: unknown[]) => mocks.renameLegadoSourceGroup(...a),
  removeLegadoSourceGroup: (...a: unknown[]) => mocks.removeLegadoSourceGroup(...a),
  listReplaceRuleGroups: (...a: unknown[]) => mocks.listReplaceRuleGroups(...a),
  renameReplaceRuleGroup: (...a: unknown[]) => mocks.renameReplaceRuleGroup(...a),
  removeReplaceRuleGroup: (...a: unknown[]) => mocks.removeReplaceRuleGroup(...a),
  batchReplaceRules: (...a: unknown[]) => mocks.batchReplaceRules(...a),
  deleteReplaceRule: (...a: unknown[]) => mocks.deleteReplaceRule(...a),
  listReplaceRules: (...a: unknown[]) => mocks.listReplaceRules(...a),
  exportSelectedReplaceRules: (...a: unknown[]) => mocks.exportSelectedReplaceRules(...a),
  upsertRuleSub: (...a: unknown[]) => mocks.upsertRuleSub(...a),
  listRuleSubs: (...a: unknown[]) => mocks.listRuleSubs(...a),
  refreshRuleSub: (...a: unknown[]) => mocks.refreshRuleSub(...a),
  deleteRuleSub: (...a: unknown[]) => mocks.deleteRuleSub(...a),
  batchLegadoSources: (...a: unknown[]) => mocks.batchLegadoSources(...a),
  listLegadoSourcesSummary: (...a: unknown[]) => mocks.listLegadoSourcesSummary(...a),
  previewLegadoSourceImport: (...a: unknown[]) => mocks.previewLegadoSourceImport(...a),
  commitLegadoSourceImport: (...a: unknown[]) => mocks.commitLegadoSourceImport(...a),
  getLegadoLoginUI: (...a: unknown[]) => mocks.getLegadoLoginUI(...a),
  runLegadoLoginAction: (...a: unknown[]) => mocks.runLegadoLoginAction(...a),
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.toasts = [];
  mocks.listLegadoSourceGroups.mockResolvedValue([{ name: 'Alpha', count: 2 }]);
  mocks.listReplaceRuleGroups.mockResolvedValue([{ name: 'Clean', count: 1 }]);
  mocks.listReplaceRules.mockResolvedValue([
    { id: 'r1', name: 'Rule 1', group: 'Clean', pattern: 'ad', isEnabled: true, order: 1 },
    { id: 'r2', name: 'Rule 2', group: '', pattern: 'foo', isEnabled: false, order: 2 },
  ]);
  mocks.listRuleSubs.mockResolvedValue([
    { id: 'sub1', name: 'Sub 1', url: 'https://example.com/sub.json', type: 0 },
  ]);
  mocks.listLegadoSourcesSummary.mockResolvedValue({ items: [], total: 0 });
  mocks.deleteRuleSub.mockResolvedValue(undefined);
});

afterEach(() => cleanup());

describe('Slice C hardening (C3-11..C3-14 + extra invariants)', () => {
  describe('[C3-11] isValidReplacePattern', () => {
    it.each([
      '',
      '(?i)',
      '(?is)',
      '|foo',
      'foo|',
      '(foo|)',
      'foo(?:bar|)',
      '(foo(?:bar|))',
      'foo\\\\|',
      '((a+)+)$',
      '(a+)+',
      '(a*)*',
      '(a{1,5})+',
      '(unclosed',
    ])('rejects invalid or dangerous regex pattern: %s', (pattern) => {
      expect(isValidReplacePattern(pattern, true)).toBe(false);
    });

    it.each([
      '\\s+',
      'ad',
      'foo\\|',
      'foo\\\\\\|',
      '(?i)advert(?:isement)?',
      '(?is)<!--.*?-->',
      '第[0-9]+章',
      'abc|def',
      '[a|]+',
    ])('accepts valid regex pattern: %s', (pattern) => {
      expect(isValidReplacePattern(pattern, true)).toBe(true);
    });

    it('accepts arbitrary non-empty plain-text patterns when isRegex is false', () => {
      expect(isValidReplacePattern('plain text (with [unclosed + *', false)).toBe(true);
      expect(isValidReplacePattern('', false)).toBe(false);
    });
  });

  describe('[C3-01/C3-04] SourceLoginDialog unsupported deduplication', () => {
    it('renders unsupported message only once and clears rows', async () => {
      mocks.getLegadoLoginUI.mockResolvedValue({
        unsupported: true,
        message: 'Browser login required',
        rows: [{ type: 'text', name: 'secret' }],
        infoMap: { secret: 'hidden' },
      });

      render(<SourceLoginDialog sourceId='s1' sourceName='S1' onClose={() => {}} />);
      const matches = await screen.findAllByText('Browser login required');
      expect(matches).toHaveLength(1);
      expect(screen.queryByRole('textbox')).toBeNull();
    });
  });

  describe('[C3-12] Nested dialog prompt errors and validation', () => {
    it('renders validation error inside GroupManageDialog nested edit dialog', async () => {
      render(<GroupManageDialog isOpen onClose={() => {}} onChanged={() => {}} />);
      await screen.findByText('Alpha');

      fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      const subDialog = screen.getByRole('dialog', { name: 'Group editing' });
      fireEvent.change(within(subDialog).getByPlaceholderText('Group name'), {
        target: { value: 'Bad,Group' },
      });
      fireEvent.click(within(subDialog).getByRole('button', { name: 'OK' }));

      expect(within(subDialog).getByRole('alert').textContent).toContain('commas/semicolons');
      expect(mocks.renameLegadoSourceGroup).not.toHaveBeenCalled();
    });

    it('renders error inside ReplaceGroupManageDialog prompt and handles empty ungroupedIds', async () => {
      render(
        <ReplaceGroupManageDialog ungroupedIds={[]} onClose={() => {}} onChanged={() => {}} />,
      );
      await screen.findByText(/Clean/);

      fireEvent.click(screen.getByRole('button', { name: 'Add to Groups' }));
      const subDialog = screen.getByRole('dialog', { name: 'Add to Groups' });

      fireEvent.change(within(subDialog).getByPlaceholderText('Group name'), {
        target: { value: 'NewGroup' },
      });
      fireEvent.click(within(subDialog).getByRole('button', { name: 'OK' }));

      expect(within(subDialog).getByRole('alert').textContent).toBe('No ungrouped rules to add');
      expect(mocks.batchReplaceRules).not.toHaveBeenCalled();
    });

    it('paginates huge ImportPreviewDialog lists and rejects delimiter in customGroup', async () => {
      const items = Array.from({ length: 150 }, (_, i) => ({
        status: 'new' as const,
        source: { bookSourceName: `Src ${i}`, bookSourceUrl: `https://s${i}.test` },
      }));
      mocks.previewLegadoSourceImport.mockResolvedValue({ items, skipped: [] });

      render(
        <DropdownProvider>
          <ImportPreviewDialog kind='source' isOpen onClose={() => {}} onImported={() => {}} />
        </DropdownProvider>,
      );

      fireEvent.change(screen.getByPlaceholderText('Paste the content you want to import'), {
        target: { value: '[{}]' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'OK' }));
      await screen.findByText('Src 0');

      expect(screen.queryByText('Src 140')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Show more (100/150)' }));
      expect(screen.getByText('Src 140')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'More' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Custom source grouping' }));
      const groupDialog = screen.getByRole('dialog', {
        name: 'Enter the custom source group name',
      });
      fireEvent.change(within(groupDialog).getByPlaceholderText('Group name'), {
        target: { value: 'A；B' },
      });
      fireEvent.click(within(groupDialog).getByRole('button', { name: 'OK' }));

      expect(within(groupDialog).getByRole('alert').textContent).toContain('commas or semicolons');
    });
  });

  describe('[C3-13] RuleSubEditDialog URL validation & RuleSubPage summary/orphans', () => {
    it('rejects non-http(s) URLs and URLs containing userinfo', async () => {
      render(
        <RuleSubEditDialog
          sub={{ url: '', type: 0 }}
          existing={[]}
          onClose={() => {}}
          onSaved={() => {}}
        />,
      );
      const urlInput = screen.getByLabelText('URL');

      fireEvent.change(urlInput, { target: { value: 'ftp://example.com/sub.json' } });
      fireEvent.click(screen.getByRole('button', { name: 'OK' }));
      expect(screen.getByRole('alert').textContent).toContain('http://');
      expect(mocks.upsertRuleSub).not.toHaveBeenCalled();

      fireEvent.change(urlInput, { target: { value: 'https://user:pass@example.com/sub.json' } });
      fireEvent.click(screen.getByRole('button', { name: 'OK' }));
      expect(screen.getByRole('alert').textContent).toContain('username or password');
      expect(mocks.upsertRuleSub).not.toHaveBeenCalled();
    });

    it('includes skipped and conflicts in refresh summary and clears orphans on delete', async () => {
      mocks.refreshRuleSub.mockResolvedValue({
        subId: 'sub1',
        imported: 1,
        updated: 2,
        unchanged: 3,
        failed: 0,
        skipped: 4,
        conflicts: 5,
        orphanedEnabled: ['src_1'],
      });

      render(
        <DropdownProvider>
          <RuleSubPage />
        </DropdownProvider>,
      );
      await screen.findByText('Sub 1');

      fireEvent.click(screen.getByRole('button', { name: /Sub 1/ }));
      await waitFor(() => expect(mocks.toasts.length).toBeGreaterThan(0));
      expect(mocks.toasts[0]!.message).toContain('skipped 4');
      expect(mocks.toasts[0]!.message).toContain('conflicts 5');
      expect(
        screen.getByText('1 sources were removed upstream but are still enabled'),
      ).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'More menu' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
      const delDialog = screen.getByRole('dialog', { name: 'Warning' });
      fireEvent.click(within(delDialog).getByRole('button', { name: 'Delete' }));
      await waitFor(() =>
        expect(mocks.deleteRuleSub).toHaveBeenCalledWith('sub1', { cleanupSources: false }),
      );
      expect(
        screen.queryByText('1 sources were removed upstream but are still enabled'),
      ).toBeNull();
    });
  });

  describe('[C3-14] ReplaceRulePage delete failure, toggle serialization, and search selection clear', () => {
    it('keeps selection when delete fails and clears hidden selection when query changes', async () => {
      mocks.deleteReplaceRule.mockRejectedValueOnce(new Error('network fail'));

      render(
        <DropdownProvider>
          <ReplaceRulePage />
        </DropdownProvider>,
      );
      await screen.findByText('Rule 1 (Clean)');

      fireEvent.click(screen.getByLabelText('Rule 1 (Clean)'));
      expect(screen.getByText('Select all (1/2)')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
      const confirmDialog = screen.getByRole('dialog', { name: 'Warning' });
      fireEvent.click(within(confirmDialog).getByRole('button', { name: 'OK' }));

      await waitFor(() => expect(mocks.deleteReplaceRule).toHaveBeenCalledTimes(1));
      await act(async () => {
        await Promise.resolve();
      });
      // Delete failed -> selection must be preserved.
      expect(screen.getByText('Select all (1/2)')).toBeTruthy();

      // Changing search query clears hidden selections.
      fireEvent.change(screen.getByPlaceholderText('Search Replacement'), {
        target: { value: 'Rule 2' },
      });
      fireEvent.change(screen.getByPlaceholderText('Search Replacement'), {
        target: { value: '' },
      });
      expect(screen.getByText('Select all (0/2)')).toBeTruthy();
    });

    it('serializes rapid per-rule toggle mutations in order', async () => {
      const order: string[] = [];
      let resolveFirst!: (v: number) => void;
      mocks.batchReplaceRules
        .mockImplementationOnce((_ids: string[], action: string) => {
          order.push(`start:${action}`);
          return new Promise<number>((resolve) => {
            resolveFirst = (v) => {
              order.push(`end:${action}`);
              resolve(v);
            };
          });
        })
        .mockImplementationOnce(async (_ids: string[], action: string) => {
          order.push(`start:${action}`);
          order.push(`end:${action}`);
          return 1;
        });

      render(
        <DropdownProvider>
          <ReplaceRulePage />
        </DropdownProvider>,
      );
      await screen.findByText('Rule 1 (Clean)');

      const switches = screen.getAllByRole('switch');
      fireEvent.click(switches[0]!); // disable
      fireEvent.click(switches[0]!); // enable

      await waitFor(() => expect(order).toEqual(['start:disable']));
      await act(async () => {
        resolveFirst(1);
        await Promise.resolve();
      });
      await waitFor(() =>
        expect(order).toEqual(['start:disable', 'end:disable', 'start:enable', 'end:enable']),
      );
    });
  });
});
