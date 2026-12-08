// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ExploreKindGrid from '@/app/library/components/ExploreKindGrid';
import type { ExploreKind } from '@/services/bookroom/exploreClient';

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (s: string) => s,
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('ExploreKindGrid', () => {
  it('renders all 6 ExploreKind types and error details accurately', async () => {
    vi.useFakeTimers();
    const onSelectUrlKind = vi.fn();
    const onRunAction = vi.fn();

    const kinds: ExploreKind[] = [
      { id: 'sec-1', title: 'Hot Categories', type: 'section' },
      { id: 'sec-url', title: 'Static Divider', type: 'url', interactive: false },
      { id: 'url-1', title: 'Fantasy', displayName: 'Epic Fantasy', type: 'url' },
      { id: 'url-2', title: 'Sci-Fi', type: 'url' },
      { id: 'txt-1', title: 'Keyword', type: 'text', value: 'initial' },
      {
        id: 'tog-left',
        title: 'Status',
        type: 'toggle',
        chars: ['[A]', '[B]'],
        default: '[A]',
      },
      {
        id: 'tog-right',
        title: 'Order',
        type: 'toggle',
        chars: ['Asc', 'Desc'],
        default: 'Asc',
        style: { layout_justifySelf: 'right' },
      },
      {
        id: 'sel-1',
        title: 'Sort',
        type: 'select',
        chars: ['Popular', 'Latest'],
        value: 'Popular',
      },
      { id: 'btn-1', title: 'Reset Filters', type: 'button' },
      {
        id: 'err-1',
        title: 'ERROR: script failed',
        displayName: 'Broken Rule',
        type: 'url',
        error: 'ReferenceError: foo is not defined\nat line 12',
      },
    ];

    render(
      <ExploreKindGrid
        kinds={kinds}
        selectedKindId='url-1'
        onSelectUrlKind={onSelectUrlKind}
        onRunAction={onRunAction}
      />,
    );

    // 1. Section headers
    expect(screen.getByRole('heading', { name: 'Hot Categories' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Static Divider' })).toBeTruthy();

    // 2. Clickable URL category chip highlights selectedKindId & shows displayName
    const fantasyBtn = screen.getByRole('button', { name: 'Epic Fantasy' });
    expect(fantasyBtn.getAttribute('aria-pressed')).toBe('true');
    const scifiBtn = screen.getByRole('button', { name: 'Sci-Fi' });
    expect(scifiBtn.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(scifiBtn);
    expect(onSelectUrlKind).toHaveBeenCalledWith(expect.objectContaining({ id: 'url-2' }));

    // 3. Text input prefilled and debounced 500ms
    const textInput = screen.getByLabelText('Keyword') as HTMLInputElement;
    expect(textInput.value).toBe('initial');
    fireEvent.change(textInput, { target: { value: 'dune' } });
    expect(onRunAction).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(499);
    });
    expect(onRunAction).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onRunAction).toHaveBeenCalledWith(expect.objectContaining({ id: 'txt-1' }), 'dune');

    // 4. Toggle left (prefix) and right (suffix) justifySelf
    const leftToggle = screen.getByRole('button', { name: '[A]Status' });
    fireEvent.click(leftToggle);
    expect(screen.getByRole('button', { name: '[B]Status' })).toBeTruthy();
    expect(onRunAction).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'tog-left' }),
      '[B]',
    );

    const rightToggle = screen.getByRole('button', { name: 'OrderAsc' });
    fireEvent.click(rightToggle);
    expect(screen.getByRole('button', { name: 'OrderDesc' })).toBeTruthy();
    expect(onRunAction).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'tog-right' }),
      'Desc',
    );

    // 5. Select dropdown
    const select = screen.getByRole('combobox', { name: 'Sort' }) as HTMLSelectElement;
    expect(select.value).toBe('Popular');
    fireEvent.change(select, { target: { value: 'Latest' } });
    expect(onRunAction).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'sel-1' }),
      'Latest',
    );

    // 6. Button action
    fireEvent.click(screen.getByRole('button', { name: 'Reset Filters' }));
    expect(onRunAction).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'btn-1' }));

    // 7. Error kind opens inline expandable detail preview
    const errBtn = screen.getByRole('button', { name: 'Broken Rule' });
    expect(errBtn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(errBtn);
    expect(errBtn.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(/ReferenceError: foo is not defined/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText(/ReferenceError: foo is not defined/)).toBeNull();
  });

  it('prefers values[kind.title] over stale values[kind.id] and uses E-Ink contrast classes without eink-bordered on active URL chips', () => {
    const kinds: ExploreKind[] = [
      { id: 'url-1', title: 'Fantasy', type: 'url' },
      { id: 'url-2', title: 'Sci-Fi', type: 'url' },
      { id: 'sel-1', title: 'Sort', type: 'select', chars: ['Popular', 'New'], value: 'Popular' },
    ];
    render(
      <ExploreKindGrid
        kinds={kinds}
        selectedKindId='url-1'
        values={{ 'sel-1': 'Popular', Sort: 'New' }}
        onSelectUrlKind={vi.fn()}
        onRunAction={vi.fn()}
      />,
    );

    const select = screen.getByRole('combobox', { name: 'Sort' }) as HTMLSelectElement;
    expect(select.value).toBe('New');

    const activeChip = screen.getByRole('button', { name: 'Fantasy' });
    const inactiveChip = screen.getByRole('button', { name: 'Sci-Fi' });
    expect(activeChip.className).toContain('eink-contrast');
    expect(activeChip.className).toContain('not-eink:bg-primary');
    expect(activeChip.className).not.toContain('eink-bordered');
    expect(inactiveChip.className).toContain('eink-bordered');
  });

  it('allows empty-string "" options in ToggleKindItem and SelectKindItem without snapping back to chars[0]', () => {
    const onRunAction = vi.fn();
    const kinds: ExploreKind[] = [
      { id: 'tog-empty', title: 'Filter', type: 'toggle', chars: ['✓', ''], value: '' },
      { id: 'sel-empty', title: 'Order', type: 'select', chars: ['ASC', ''], value: '' },
    ];
    const { rerender } = render(
      <ExploreKindGrid
        kinds={kinds}
        values={{ Filter: '', Order: '' }}
        onSelectUrlKind={vi.fn()}
        onRunAction={onRunAction}
      />,
    );

    const toggle = screen.getByRole('button', { name: 'Filter' });
    expect(toggle.textContent).toBe('Filter');
    const select = screen.getByRole('combobox', { name: 'Order' }) as HTMLSelectElement;
    expect(select.value).toBe('');

    // Selecting 'ASC' then back to '' preserves '' on re-render
    fireEvent.change(select, { target: { value: 'ASC' } });
    expect(onRunAction).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'sel-empty' }),
      'ASC',
    );
    fireEvent.change(select, { target: { value: '' } });
    expect(onRunAction).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'sel-empty' }), '');

    rerender(
      <ExploreKindGrid
        kinds={[
          { id: 'tog-empty', title: 'Filter', type: 'toggle', chars: ['✓', ''], value: '✓' },
          { id: 'sel-empty', title: 'Order', type: 'select', chars: ['ASC', ''], value: '' },
        ]}
        values={{ Filter: '✓', Order: '' }}
        onSelectUrlKind={vi.fn()}
        onRunAction={onRunAction}
      />,
    );
    expect((screen.getByRole('combobox', { name: 'Order' }) as HTMLSelectElement).value).toBe('');

    // Toggling from '✓' -> '' calls onRunAction with '' and stays at ''
    fireEvent.click(screen.getByRole('button', { name: '✓Filter' }));
    expect(onRunAction).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'tog-empty' }), '');
    expect(screen.getByRole('button', { name: 'Filter' })).toBeTruthy();
  });

  it('cancels pending TextKindItem debounce timer when externalValue or disabled updates', () => {
    vi.useFakeTimers();
    const onRunAction = vi.fn();
    const textKind: ExploreKind = { id: 'txt-1', title: 'Keyword', type: 'text', value: 'init' };

    const { rerender } = render(
      <ExploreKindGrid
        kinds={[textKind]}
        values={{ Keyword: 'init' }}
        onSelectUrlKind={vi.fn()}
        onRunAction={onRunAction}
      />,
    );

    const input = screen.getByLabelText('Keyword') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'typed' } });

    // Server updates externalValue within 500ms -> pending debounce must be cancelled.
    rerender(
      <ExploreKindGrid
        kinds={[textKind]}
        values={{ Keyword: 'server-reset' }}
        onSelectUrlKind={vi.fn()}
        onRunAction={onRunAction}
      />,
    );
    expect((screen.getByLabelText('Keyword') as HTMLInputElement).value).toBe('server-reset');

    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(onRunAction).not.toHaveBeenCalled();

    // Flipping disabled=true mid-debounce also cancels the timer.
    fireEvent.change(screen.getByLabelText('Keyword'), { target: { value: 'draft' } });
    rerender(
      <ExploreKindGrid
        kinds={[textKind]}
        values={{ Keyword: 'server-reset' }}
        disabled
        onSelectUrlKind={vi.fn()}
        onRunAction={onRunAction}
      />,
    );
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(onRunAction).not.toHaveBeenCalled();
  });

  it('renders mobile-safe bubble chips and invokes onRetry from expanded error details', () => {
    const onRetry = vi.fn();
    const kinds: ExploreKind[] = [
      { id: 'url-a', title: 'Fantasy', type: 'url' },
      { id: 'err-a', title: 'Script failed', type: 'url', error: 'TypeError: boom' },
    ];
    render(
      <ExploreKindGrid
        kinds={kinds}
        onSelectUrlKind={vi.fn()}
        onRunAction={vi.fn()}
        onRetry={onRetry}
      />,
    );

    const chip = screen.getByRole('button', { name: 'Fantasy' });
    expect(chip.className).toContain('inline-flex');
    expect(chip.className).toContain('max-w-[calc(50%-0.375rem)]');
    expect(chip.className).toContain('rounded-full');

    fireEvent.click(screen.getByRole('button', { name: 'Script failed' }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
