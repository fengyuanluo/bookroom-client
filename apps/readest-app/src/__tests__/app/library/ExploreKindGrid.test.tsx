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
});
