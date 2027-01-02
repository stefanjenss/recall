import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { cardPosition, noHorizontalScroll, readStore, waitForSavedDraft } from './helpers';

const COUNT_EQUAL = {
  topic: 'Python unittest',
  kind: 'compare',
  question:
    'Reconciliation IDs may arrive out of order, but duplicate counts must match. Which unittest assertion fits?\n\n```python\nself._____(actual_ids, [4, 4, 9])\n```',
  answer: '`assertCountEqual`\n\n```python\nself.assertCountEqual(actual_ids, [4, 4, 9])\n```\n\nSets would lose the duplicate.',
  source: null,
  choices: { correct: 'assertCountEqual', distractors: ['assertListEqual', 'assertSetEqual', 'assertSequenceEqual'] },
};
const IDENTITY = {
  topic: 'Python unittest',
  kind: 'recall',
  question: 'Compare with None using `x _____ None`.',
  answer: '`is`\n\nIdentity, not equality.',
  source: null,
  choices: null,
};
const ESSAY = { topic: 'Python unittest', kind: 'explain', question: 'Why test?', answer: 'To catch regressions.' };

async function previewCards(page: Page, cards: unknown[]) {
  await page.goto('./#/add/import');
  await page.getByLabel('Cards as JSON or tab-separated text').fill(JSON.stringify({ format: 'recall-v1', cards }));
  await page.getByRole('button', { name: 'Preview import' }).click();
}

async function importCards(page: Page, cards: unknown[]) {
  await previewCards(page, cards);
  await page.getByRole('button', { name: /^Add \d+ cards?$/ }).click();
  await expect(page.getByText(/^Added \d+ card/).first()).toBeVisible();
}

async function start(page: Page) {
  await page.goto('./');
  await page.getByRole('button', { name: /Start review/ }).click();
  await expect(page.getByRole('button', { name: /Reveal answer/ })).toBeVisible();
}

const input = (page: Page) => page.getByRole('textbox', { name: 'Missing text' });
type StoredReview = { rating: number | null; mode: string; response: string };

test('a blank is typed, checked exactly, and rated by the learner whatever the check says', async ({ page }) => {
  await importCards(page, [COUNT_EQUAL]);
  await start(page);
  await expect(page.locator('.practice__meta')).toContainText('Fill in the blank');
  await expect(page.locator('.practice__question')).toContainText('self._____(actual_ids');
  // Nothing on the page gives the answer away.
  expect(await page.content()).not.toContain('assertCountEqual');
  await expect(input(page)).not.toBeFocused();

  const check = page.getByRole('button', { name: /Check answer/ });
  await expect(check).toBeDisabled();
  await input(page).fill('   ');
  await expect(check).toBeDisabled();
  await input(page).press('Enter');
  await expect(check).toBeVisible();

  // Space and digits are text here. An Enter that is held down, or belongs to an IME, doesn't check.
  await input(page).fill('');
  await input(page).pressSequentially('a 1 2');
  await expect(input(page)).toHaveValue('a 1 2');
  for (const init of [{ repeat: true }, { isComposing: true }, { keyCode: 229 }]) {
    const allowed = await input(page).evaluate(
      (el, i) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...i })),
      init,
    );
    expect(allowed).toBe(false);
  }

  await input(page).fill('<b>assertcountequal</b>');
  await input(page).press('Enter');
  await expect(page.getByRole('heading', { name: 'Doesn’t match' })).toBeFocused();
  await expect(page.locator('.practice__frozen-text')).toHaveText('<b>assertcountequal</b>');
  await expect(page.getByText('Sets would lose the duplicate.')).toBeVisible();
  expect(await readStore(page, 'reviews')).toHaveLength(0);

  // Wrong, rated Good: scheduling follows the rating.
  await page.keyboard.press('3');
  await expect(page.getByRole('heading', { name: 'Session complete' })).toBeVisible();
  const reviews = await readStore<StoredReview>(page, 'reviews');
  expect(reviews).toMatchObject([{ rating: 3, mode: 'recall', response: '<b>assertcountequal</b>' }]);
});

test('draft, confidence, and result survive reloads; a correct answer can still be rated Again', async ({ page }) => {
  await importCards(page, [COUNT_EQUAL]);
  await start(page);
  await input(page).fill(' assertCountEqual ');
  await page.getByRole('radio', { name: 'Unsure' }).check();
  await waitForSavedDraft(page, ' assertCountEqual ', 'unsure');
  await page.reload();
  await expect(input(page)).toHaveValue(' assertCountEqual ');
  await expect(page.getByRole('radio', { name: 'Unsure' })).toBeChecked();
  await page.getByRole('button', { name: /Check answer/ }).click();
  await expect(page.getByRole('heading', { name: 'Correct', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Correct', exact: true })).toBeVisible();
  await expect(page.getByText('Confidence: Unsure')).toBeVisible();
  await page.getByRole('button', { name: /^Again/ }).click();
  await expect(page.getByRole('heading', { name: 'Session complete' })).toBeVisible();
  expect(await readStore<StoredReview>(page, 'reviews')).toMatchObject([{ rating: 1, response: ' assertCountEqual ' }]);
});

test('revealing with nothing typed is neutral, and a card without options works', async ({ page }) => {
  await importCards(page, [IDENTITY]);
  await start(page);
  await expect(page.getByRole('button', { name: 'Show options' })).toHaveCount(0);
  await page.locator('.practice__question').click();
  await page.keyboard.press('Space');
  await expect(page.getByRole('heading', { name: 'Revealed without a typed answer' })).toBeFocused();
  await expect(page.getByRole('heading', { name: /Correct|Doesn’t match/ })).toHaveCount(0);
});

test('switching a blank to its options keeps the draft and scores only the pick', async ({ page }) => {
  await importCards(page, [COUNT_EQUAL]);
  await start(page);
  await input(page).fill('assertSame');
  await page.getByRole('button', { name: 'Show options' }).click();
  await expect(page.getByRole('heading', { name: 'Choose the best answer' })).toBeFocused();
  await expect(input(page)).toHaveCount(0);
  await expect(page.locator('.practice__meta')).not.toContainText('Fill in the blank');
  await page.getByRole('button', { name: /assertCountEqual/ }).click();
  await expect(page.getByRole('heading', { name: 'Correct', exact: true })).toBeVisible();
  await expect(page.getByText('assertSame')).toBeVisible();
  await page.getByRole('button', { name: /Continue/ }).click();
  await expect(page.getByRole('heading', { name: 'Session complete' })).toBeVisible();
  expect(await readStore<StoredReview>(page, 'reviews')).toMatchObject([{ rating: null, mode: 'quick-check' }]);
});

test('an edit in another tab stops a stale rating and keeps the draft for the updated card', async ({ page, context }) => {
  await importCards(page, [COUNT_EQUAL]);
  await start(page);
  await input(page).fill('assertCountEqual');
  await page.getByRole('button', { name: /Check answer/ }).click();
  await expect(page.getByRole('heading', { name: 'Correct', exact: true })).toBeVisible();

  const other = await context.newPage();
  await other.goto('./#/collection');
  await other.locator('.card-row').first().click();
  await other.getByRole('textbox', { name: 'Missing text' }).fill('assertCountEqual2');
  await other.getByRole('button', { name: 'Save changes' }).click();
  await expect(other.getByText(/Changes saved/)).toBeVisible();

  // Reloaded, the screen has the new text but the old answer, so it makes no claim about it.
  await page.reload();
  await expect(page.getByText(/edited after you answered/)).toBeVisible();
  await page.getByRole('button', { name: /^Good/ }).click();
  await expect(page.getByText('This card was edited', { exact: true })).toBeVisible();
  expect(await readStore(page, 'reviews')).toHaveLength(0);
  await page.getByRole('button', { name: 'Load the updated card' }).click();
  await expect(input(page)).toHaveValue('assertCountEqual');
});

test('import counts blanks, explains broken ones without blocking them, and leaves ordinary cards alone', async ({ page }) => {
  const broken = { ...COUNT_EQUAL, question: 'Use ______ here.' };
  await previewCards(page, [COUNT_EQUAL, IDENTITY, broken, ESSAY]);
  await expect(
    page.getByText('2 fill in the blank · 2 multiple choice · 1 with a blank that won’t work (see below)'),
  ).toBeVisible();
  const row = page.locator('.draft').nth(2);
  await expect(row).toContainText('6 underscores long');
  await expect(row.locator('.draft__status')).toHaveText('Will import as ordinary card');
  await expect(page.locator('.draft__status').first()).toHaveText('Ready');
  await expect(page.locator('.draft').nth(3)).not.toContainText(/blank/);

  // Fixing it in the preview updates the count.
  await row.getByRole('button', { name: 'Edit' }).click();
  await row.getByRole('textbox', { name: 'Question' }).fill('Use _____ here.');
  await expect(page.getByText('3 fill in the blank · 2 multiple choice')).toBeVisible();
  await expect(row.locator('.draft__status')).toHaveText('Ready');
  await page.getByRole('button', { name: 'Add 4 cards' }).click();
  await expect(page.getByText(/^Added 4 cards/).first()).toBeVisible();

  // The counts are of what will be added, so skipped duplicates are left out until they're kept.
  await previewCards(page, [COUNT_EQUAL, IDENTITY, { ...IDENTITY, question: 'Is `x _____ None` right?' }]);
  await expect(page.getByText('2 duplicates skipped')).toBeVisible();
  await expect(page.getByText('1 fill in the blank', { exact: true })).toBeVisible();
  await page.getByRole('checkbox', { name: 'Keep it anyway' }).first().check();
  await expect(page.getByText('2 fill in the blank · 1 multiple choice')).toBeVisible();
});

test('writing and editing a blank: insert at the cursor, options stay in step, discard restores', async ({ page }) => {
  await page.goto('./#/add');
  const question = page.getByRole('textbox', { name: 'Question' });
  await question.fill('Compare with None using is here.');
  await question.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(24, 26));
  await page.getByRole('button', { name: /^Fill in the blank/ }).click();
  await page.getByRole('button', { name: 'Insert blank' }).click();
  await expect(question).toHaveValue('Compare with None using `_____` here.');
  await expect(input(page)).toHaveValue('is');
  await expect(page.getByRole('textbox', { name: 'Answer' })).toHaveValue('`is`');
  await expect(page.getByText(/Ready\. Practice will ask for/)).toBeVisible();

  await page.getByRole('button', { name: /^Multiple-choice options/ }).click();
  await page.getByLabel('Correct option').fill('==');
  await page.getByLabel('Wrong option 1').fill('in');
  await expect(page.getByText(/isn’t the same as the missing text/)).toBeVisible();
  await page.getByRole('button', { name: 'Replace the correct option with the missing text' }).click();
  await expect(page.getByLabel('Correct option')).toHaveValue('is');
  await page.getByRole('button', { name: 'Save card' }).click();
  await expect(page.getByText(/Card added/)).toBeVisible();

  await page.goto('./#/collection');
  await expect(page.locator('.card-row__question')).toContainText('_____');
  await page.locator('.card-row').first().click();
  await input(page).fill('is not');
  await expect(page.getByLabel('Correct option')).toHaveValue('is not');
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(input(page)).toHaveValue('is');
  await input(page).fill('is not');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText(/Changes saved/)).toBeVisible();
  const cards = await readStore<{ answer: string; contentVersion: number; choices: { correct: string } }>(page, 'cards');
  expect(cards).toMatchObject([{ answer: '`is not`', contentVersion: 2, choices: { correct: 'is not' } }]);
});

test('blank screens pass axe and fit 320 CSS px, at the largest reading size too', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 320, height: 640 } });
  const page = await context.newPage();
  const passes = async (label: string) => {
    const { violations } = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze();
    expect(
      violations.map((v) => v.id),
      label,
    ).toEqual([]);
    await noHorizontalScroll(page);
  };
  await page.goto('./#/settings');
  await page.getByRole('radio', { name: /Larger/ }).check();
  await previewCards(page, [COUNT_EQUAL, { ...COUNT_EQUAL, question: 'Use ______ here.' }]);
  await passes('import preview');
  await page.getByRole('button', { name: 'Edit' }).nth(1).click();
  await passes('editing a broken blank');
  await page.getByRole('button', { name: 'Remove' }).nth(1).click();
  await page.getByRole('button', { name: 'Add 1 card' }).click();
  await expect(page.getByText(/^Added 1 card/).first()).toBeVisible();
  await start(page);
  await passes('answering');
  await input(page).fill('assertCountEqualWithAnExtremelyLongNameThatHasNoPlaceToBreak');
  await page.getByRole('button', { name: /Check answer/ }).click();
  await expect(page.getByRole('heading', { name: 'Doesn’t match' })).toBeVisible();
  await expect(cardPosition(page)).toContainText('Card 1 of 1');
  await passes('checked');
  await context.close();
});
