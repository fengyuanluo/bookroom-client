// @vitest-environment happy-dom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DropdownProvider } from '@/context/DropdownContext';
import RuleSubPage from '@/app/sources/subs/page';
import ReplaceRulePage from '@/app/sources/replace/page';
import ReplaceEditPage from '@/app/sources/replace/edit/page';

const mocks = vi.hoisted(() => ({
  listRuleSubs: vi.fn(),
  upsertRuleSub: vi.fn(),
  refreshRuleSub: vi.fn(),
  deleteRuleSub: vi.fn(),
  batchLegadoSources: vi.fn(),
  listLegadoSourcesSummary: vi.fn(),
  listReplaceRules: vi.fn(),
  listReplaceRuleGroups: vi.fn(),
  batchReplaceRules: vi.fn(),
  deleteReplaceRule: vi.fn(),
  patchReplaceRule: vi.fn(),
  exportSelectedReplaceRules: vi.fn(),
  router: { push: vi.fn(), back: vi.fn(), replace: vi.fn() },
  searchParams: new URLSearchParams(),
}));

const translate = (key: string, opts?: Record<string, string | number>) =>
  opts ? key.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(opts[name] ?? '')) : key;

vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => translate }));
vi.mock('@/hooks/useAppRouter', () => ({ useAppRouter: () => mocks.router }));
vi.mock('next/navigation', () => ({ useSearchParams: () => mocks.searchParams }));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ appService: { saveFile: vi.fn(async () => true) } }),
}));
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
vi.mock('@/components/legado/ImportPreviewDialog', () => ({
  __esModule: true,
  default: () => null,
}));
vi.mock('@/services/bookroom/discoverApi', () => ({
  listRuleSubs: (...a: unknown[]) => mocks.listRuleSubs(...a),
  upsertRuleSub: (...a: unknown[]) => mocks.upsertRuleSub(...a),
  refreshRuleSub: (...a: unknown[]) => mocks.refreshRuleSub(...a),
  deleteRuleSub: (...a: unknown[]) => mocks.deleteRuleSub(...a),
  batchLegadoSources: (...a: unknown[]) => mocks.batchLegadoSources(...a),
  listLegadoSourcesSummary: (...a: unknown[]) => mocks.listLegadoSourcesSummary(...a),
  listReplaceRules: (...a: unknown[]) => mocks.listReplaceRules(...a),
  listReplaceRuleGroups: (...a: unknown[]) => mocks.listReplaceRuleGroups(...a),
  batchReplaceRules: (...a: unknown[]) => mocks.batchReplaceRules(...a),
  deleteReplaceRule: (...a: unknown[]) => mocks.deleteReplaceRule(...a),
  patchReplaceRule: (...a: unknown[]) => mocks.patchReplaceRule(...a),
  exportSelectedReplaceRules: (...a: unknown[]) => mocks.exportSelectedReplaceRules(...a),
  renameReplaceRuleGroup: vi.fn(),
  removeReplaceRuleGroup: vi.fn(),
}));

const renderWithDropdowns = (ui: React.ReactElement) =>
  render(<DropdownProvider>{ui}</DropdownProvider>);

const RULES = [
  { id: 'a', name: 'Ads', group: 'Clean', pattern: 'ad', isEnabled: true, order: 1 },
  { id: 'b', name: 'Spaces', group: 'Format,Clean', pattern: '\\s+', isEnabled: false, order: 2 },
  { id: 'c', name: 'Typos', group: '', pattern: 'teh', isEnabled: true, order: 3 },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.searchParams = new URLSearchParams();
  mocks.listRuleSubs.mockResolvedValue([]);
  mocks.batchLegadoSources.mockResolvedValue(1);
  mocks.listLegadoSourcesSummary.mockResolvedValue({ items: [], total: 0 });
  mocks.listReplaceRules.mockResolvedValue(RULES);
  mocks.listReplaceRuleGroups.mockResolvedValue([
    { name: 'Clean', count: 2 },
    { name: 'Format', count: 1 },
  ]);
  mocks.batchReplaceRules.mockResolvedValue(2);
  mocks.deleteRuleSub.mockResolvedValue(undefined);
  mocks.patchReplaceRule.mockImplementation(async (_id: string, rule: unknown) => rule);
});

afterEach(() => cleanup());

describe('RuleSubPage', () => {
  it('shows the Legado empty hint and an edit dialog with only book-source / replace-rule types and no script field', async () => {
    renderWithDropdowns(<RuleSubPage />);
    expect(
      await screen.findByText(/Add the rule import address provided by the bosses/),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    const dialog = screen.getByRole('dialog', { name: 'Rule Subscription' });
    const options = within(dialog)
      .getAllByRole('option')
      .map((o) => o.textContent);
    expect(options).toEqual(['Book source', 'Replace rules']);
    expect(dialog.querySelector('textarea')).toBeNull();
    expect(within(dialog).queryByText(/\b(pre-fetch|script|js)\b/i)).toBeNull();
  });

  it('surfaces orphaned enabled sources after a refresh and deletes them only after confirmation', async () => {
    mocks.listRuleSubs.mockResolvedValue([
      { id: 'sub1', name: 'Shared', url: 'https://example.com/s.json', type: 0 },
    ]);
    mocks.refreshRuleSub.mockResolvedValue({
      subId: 'sub1',
      imported: 0,
      orphanedEnabled: ['src_a', 'src_b'],
      orphanedEnabledCount: 2,
    });
    mocks.batchLegadoSources.mockResolvedValue(2);
    renderWithDropdowns(<RuleSubPage />);
    await screen.findByText('Shared');

    fireEvent.click(screen.getByRole('button', { name: /Shared/ }));
    expect(
      await screen.findByText('2 sources were removed upstream but are still enabled'),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Manage' }));
    expect(mocks.router.push).toHaveBeenCalledWith('/sources?subId=sub1&filter=enabled');

    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    const dialog = screen.getByRole('dialog', { name: 'Warning' });
    expect(
      within(dialog).getByText('Delete 2 sources that were removed from this subscription?'),
    ).toBeTruthy();
    expect(mocks.batchLegadoSources).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
    await waitFor(() =>
      expect(mocks.batchLegadoSources).toHaveBeenCalledWith(['src_a', 'src_b'], 'delete'),
    );
  });

  it('confirms deletion with the orphan-source cleanup option unchecked by default', async () => {
    mocks.listRuleSubs.mockResolvedValue([
      { id: 'sub1', name: 'Shared', url: 'https://example.com/s.json', type: 0 },
    ]);
    renderWithDropdowns(<RuleSubPage />);
    await screen.findByText('Shared');

    fireEvent.click(screen.getByRole('button', { name: 'More menu' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));

    const dialog = screen.getByRole('dialog', { name: 'Warning' });
    const cleanup = within(dialog).getByRole('checkbox') as HTMLInputElement;
    expect(cleanup.checked).toBe(false);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() =>
      expect(mocks.deleteRuleSub).toHaveBeenCalledWith('sub1', { cleanupSources: false }),
    );
  });
});

describe('ReplaceRulePage', () => {
  const ruleLabels = () =>
    screen
      .getAllByRole('checkbox')
      .map((el) => el.closest('label')?.textContent ?? '')
      .filter((t) => t && !t.startsWith('Select all') && !t.startsWith('Cancel select all'));

  it('filters locally by search text and by the Groups menu', async () => {
    renderWithDropdowns(<ReplaceRulePage />);
    await screen.findByText('Ads (Clean)');

    fireEvent.change(screen.getByPlaceholderText('Search Replacement'), {
      target: { value: 'typ' },
    });
    expect(ruleLabels()).toEqual(['Typos']);

    fireEvent.change(screen.getByPlaceholderText('Search Replacement'), {
      target: { value: '' },
    });
    const pickGroupFilter = (name: RegExp) => {
      fireEvent.click(screen.getByRole('button', { name: 'More' }));
      fireEvent.click(screen.getByRole('button', { name: 'Groups' }));
      fireEvent.click(screen.getByRole('menuitem', { name }));
    };
    pickGroupFilter(/^Format - /);
    expect(ruleLabels()).toEqual(['Spaces (Format,Clean)']);
    // The menu writes Legado's filter keyword into the search box.
    expect((screen.getByPlaceholderText('Search Replacement') as HTMLInputElement).value).toBe(
      'group:Format',
    );

    pickGroupFilter(/^Ungrouped - /);
    expect(ruleLabels()).toEqual(['Typos']);
  });

  it('runs selection-bar actions through batchReplaceRules with the selected ids in list order', async () => {
    renderWithDropdowns(<ReplaceRulePage />);
    await screen.findByText('Ads (Clean)');

    fireEvent.click(screen.getByLabelText('Typos'));
    fireEvent.click(screen.getByLabelText('Ads (Clean)'));
    expect(screen.getByText('Select all (2/3)')).toBeTruthy();

    const bar = screen.getByRole('contentinfo');
    fireEvent.click(within(bar).getByRole('button', { name: 'More menu' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Enable selected' }));
    await waitFor(() => expect(mocks.batchReplaceRules).toHaveBeenCalledWith(['a', 'c'], 'enable'));

    fireEvent.click(within(bar).getByRole('button', { name: 'More menu' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Selection To Top' }));
    await waitFor(() => expect(mocks.batchReplaceRules).toHaveBeenCalledWith(['a', 'c'], 'toTop'));
  });
});

describe('ReplaceEditPage', () => {
  it('rejects an invalid regex and saves a valid new rule via PATCH upsert', async () => {
    renderWithDropdowns(<ReplaceEditPage />);
    const pattern = await screen.findByLabelText('Pattern');

    fireEvent.change(pattern, { target: { value: '(unclosed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Pattern is empty or not a valid regular expression.',
    );
    expect(pattern.getAttribute('aria-invalid')).toBe('true');
    expect(pattern.className).toContain('input-error');
    expect(mocks.patchReplaceRule).not.toHaveBeenCalled();

    // The same text is fine as a plain-text rule.
    fireEvent.click(screen.getByLabelText('Using Regex'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.patchReplaceRule).toHaveBeenCalledTimes(1));
    const [id, rule] = mocks.patchReplaceRule.mock.calls[0]!;
    expect(id).toMatch(/^rr_[0-9a-z-]+$/i);
    expect(rule).toMatchObject({
      id,
      pattern: '(unclosed',
      isRegex: false,
      isEnabled: true,
      scopeContent: true,
      scopeTitle: false,
      timeoutMillisecond: 3000,
      order: 4,
    });
  });
});
