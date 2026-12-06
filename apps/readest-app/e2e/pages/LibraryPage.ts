import type { Locator, Page } from '@playwright/test';
import { BasePage } from './BasePage';

/**
 * The library page (`/library`, also rendered at `/`).
 */
export class LibraryPage extends BasePage {
  readonly container: Locator;
  readonly header: Locator;
  readonly bookshelf: Locator;
  readonly searchInput: Locator;
  readonly clearSearchButton: Locator;
  readonly bookroomEmptyState: Locator;
  readonly switchToLocalButton: Locator;
  readonly emptyState: Locator;
  readonly emptyStateImportButton: Locator;
  readonly importMenu: Locator;
  readonly localFileImportItem: Locator;

  constructor(page: Page) {
    super(page);
    this.container = page.locator('[aria-label="Your Library"]');
    this.header = page.locator('[aria-label="Library Header"]');
    this.bookshelf = page.locator('[aria-label="Bookshelf"]');
    this.searchInput = page.locator('.search-input');
    this.clearSearchButton = page.locator('[aria-label="Clear Search"]');
    this.bookroomEmptyState = page.getByRole('heading', { name: 'Sign in to BookRoom' });
    this.switchToLocalButton = this.bookshelf.getByRole('button', {
      name: 'Switch to This Device',
      exact: true,
    });
    this.emptyState = page.getByRole('heading', { name: 'Start your library' });
    this.emptyStateImportButton = this.bookshelf.getByRole('button', {
      name: 'Import Books',
      exact: true,
    });
    this.importMenu = page.locator('.menu-container');
    this.localFileImportItem = this.importMenu.getByRole('menuitem', { name: 'From Local File' });
  }

  async goto(): Promise<void> {
    await this.page.goto('/library');
    await this.container.waitFor({ state: 'visible' });
  }

  /**
   * Fresh unauthenticated sessions default to the BookRoom remote
   * (`Sign in to BookRoom`). Switch to the local device remote before
   * asserting local empty-library state or importing local books.
   */
  async switchToLocal(): Promise<void> {
    await this.container.waitFor({ state: 'visible' });
    await this.emptyStateImportButton.or(this.switchToLocalButton).waitFor({ state: 'visible' });
    if (await this.switchToLocalButton.isVisible()) {
      await this.switchToLocalButton.click();
      await this.emptyStateImportButton.waitFor({ state: 'visible' });
    }
  }

  /**
   * All book cards currently shown in the bookshelf. Book cards are
   * `div[role="button"]`; the trailing "+" import tile is a `<button>`, so it
   * is naturally excluded.
   */
  bookCards(): Locator {
    return this.bookshelf.locator('div[role="button"]');
  }

  /**
   * Import a book file via the empty-state "Import Books" button, which opens
   * the same import menu as the library header "+" button.
   *
   * The file `<input>` is created off-DOM (see `useFileSelector.selectFileWeb`),
   * so a `filechooser` event must be awaited rather than locating an
   * `<input type="file">`.
   */
  async importBook(filePath: string): Promise<void> {
    await this.switchToLocal();
    await this.emptyStateImportButton.click();
    await this.localFileImportItem.waitFor({ state: 'visible' });

    const chooserPromise = this.page.waitForEvent('filechooser');
    await this.localFileImportItem.click();
    const chooser = await chooserPromise;
    await chooser.setFiles(filePath);
  }

  async openFirstBook(): Promise<void> {
    await this.bookCards().first().click();
  }
}
