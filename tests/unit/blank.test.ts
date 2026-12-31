import { describe, expect, it } from 'vitest';
import { buildAssistantPrompt } from '../../src/content/assistantPrompt';
import { buildContentExport } from '../../src/content/exportContent';
import { checkDrafts, parseImportText, toDrafts } from '../../src/content/import';
import type { Card } from '../../src/domain/types';
import {
  blankKey,
  checkBlank,
  diagnoseBlank,
  followBlankKey,
  insertBlank,
  withBlankKey,
  type BlankSource,
} from '../../src/domain/blank';
import { plainExcerpt, renderMarkdown } from '../../src/ui/markdown';

const card = (patch: Partial<BlankSource> = {}): BlankSource => ({
  question: 'Which assertion fits?\n\n```python\nself._____(actual_ids, [4, 4, 9])\n```',
  answer: '`assertCountEqual`\n\n```python\nself.assertCountEqual(actual_ids, [4, 4, 9])\n```',
  choices: { correct: 'assertCountEqual', distractors: ['assertListEqual', 'assertSetEqual'] },
  ...patch,
});

describe('recognizing a fill-in-the-blank card', () => {
  it.each<[string, Partial<BlankSource>]>([
    ['fenced code', {}],
    ['prose', { question: 'Use `_____` to ignore order.' }],
    ['a bare blank in prose', { question: 'Use _____ to ignore order.' }],
    ['no options', { choices: null }],
    ['CRLF line endings', { answer: '`assertCountEqual`\r\n\r\nIgnores order.' }],
    ['no explanation', { answer: '`assertCountEqual`' }],
    ['short underscore runs beside the blank', { question: 'In `__init__`, `____` and `_x`, call _____.' }],
  ])('accepts %s', (_name, patch) => {
    expect(blankKey(card(patch))).toBe('assertCountEqual');
    expect(diagnoseBlank(card(patch)).problems).toEqual([]);
  });

  it.each<[string, Partial<BlankSource>, RegExp, boolean]>([
    ['no blank', { question: 'What does `__init__` do?' }, /no blank/, false],
    ['four underscores', { question: 'Use ____ here.' }, /no blank/, false],
    ['six underscores', { question: 'Use ______ here.' }, /6 underscores long/, true],
    ['two blanks', { question: '_____ and _____' }, /2 blanks/, true],
    ['an ordinary first line', { answer: 'Use `assertCountEqual`.' }, /first line/, true],
    ['text after the key', { answer: '`assertCountEqual` ignores order.' }, /first line/, true],
    ['an empty key', { answer: '` `\n\nText' }, /first line/, true],
    ['a backtick in the key', { answer: '`a`b`' }, /first line/, true],
    ['a fence on the first line', { answer: '```python\nx\n```' }, /first line/, true],
    ['a padded key', { answer: '`assertCountEqual `' }, /space at the start or end/, true],
    ['a long key', { answer: `\`${'é'.repeat(501)}\``, choices: null }, /over 500/, true],
    ['a different correct option', { choices: { correct: 'assertEqual', distractors: ['x'] } }, /isn’t the same/, true],
    ['a correct option in backticks', { choices: { correct: '`assertCountEqual`', distractors: ['x'] } }, /isn’t the same/, true],
    ['a key that is a wrong option', { choices: { correct: 'x', distractors: ['assertCountEqual'] } }, /wrong options/, true],
  ])('falls back to an ordinary card for %s, and says why', (_name, patch, problem, hasMarker) => {
    const result = diagnoseBlank(card(patch));
    expect(result.key).toBeNull();
    expect(blankKey(card(patch))).toBeNull();
    expect(result.hasMarker).toBe(hasMarker);
    expect(result.problems.join(' ')).toMatch(problem);
  });

  it('allows a key of exactly 500 characters', () => {
    const key = 'é'.repeat(500);
    expect(blankKey(card({ answer: `\`${key}\``, choices: null }))).toBe(key);
  });
});

describe('checking a response', () => {
  it.each(['assertEqual', 'assert_called_once_with', '-O', 'is', 'None', 'not in'])('matches %s exactly', (key) => {
    expect(checkBlank(key, key)).toBe('correct');
    expect(checkBlank(`  ${key}\t`, key)).toBe('correct');
  });

  it.each(['assertequal', 'assertEquals', 'self.assertEqual', 'assertEqual()', '`assertEqual`'])('does not match %s', (r) => {
    expect(checkBlank(r, 'assertEqual')).toBe('incorrect');
  });

  it('counts inner spaces', () => expect(checkBlank('not  in', 'not in')).toBe('incorrect'));

  it.each(['', '   \t'])('is neutral for an empty response', (r) => expect(checkBlank(r, 'is')).toBe('unanswered'));
});

describe('authoring', () => {
  it('writes, replaces, and removes the key without touching the explanation', () => {
    expect(withBlankKey('Because.\n\n  Kept  ', 'is')).toBe('`is`\n\nBecause.\n\n  Kept  ');
    expect(withBlankKey('`is`\r\n\r\nBecause.', 'is not')).toBe('`is not`\r\n\r\nBecause.');
    expect(withBlankKey('`is`\n\nBecause.', '')).toBe('Because.');
    expect(withBlankKey('Because.', '')).toBe('Because.');
    expect(withBlankKey('', '`is`')).toBe('`is`');
    // Replacement patterns in a key are plain text.
    expect(withBlankKey('`x`', "$&$'")).toBe("`$&$'`");
  });

  it('keeps an agreeing correct option in step, and leaves a different one alone', () => {
    const agree = { correct: 'is', distractors: ['==', ''] };
    expect(followBlankKey(agree, 'is', 'in').correct).toBe('in');
    expect(followBlankKey({ ...agree, correct: '' }, '', 'i').correct).toBe('i');
    expect(followBlankKey({ ...agree, correct: 'other' }, 'is', 'in').correct).toBe('other');
    expect(followBlankKey({ correct: '', distractors: ['', ''] }, '', 'i').correct).toBe('');
  });

  it.each([
    ['Use |here.', 'Use `_____`|here.'],
    ['Use [this] here.', 'Use `_____`| here.'],
    ['Use `a.|()`', 'Use `a._____|()`'],
    ['A\n\n```python\nself.|(x)\n```', 'A\n\n```python\nself._____|(x)\n```'],
    ['```\na\n```\nThen |', '```\na\n```\nThen `_____`|'],
    ['~~~\n```\n|', '~~~\n```\n_____|'],
  ])('inserts a blank into %j', (before, after) => {
    const text = before.replace(/[|[\]]/g, '');
    const start = before.search(/[|[]/);
    const end = before.includes(']') ? before.indexOf(']') - 1 : start;
    const { question, cursor } = insertBlank(text, start, end);
    expect(`${question.slice(0, cursor)}|${question.slice(cursor)}`).toBe(after);
  });
});

describe('content export', () => {
  it('round-trips the key, the options, and the explanation', () => {
    const stored: Card = {
      ...card(),
      id: 'c1',
      topic: 'Python',
      kind: 'compare',
      source: null,
      contentVersion: 1,
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
    };
    const parsed = parseImportText(JSON.stringify(buildContentExport([stored], 0)));
    if (!parsed.ok) throw new Error(parsed.error);
    const [check] = checkDrafts(toDrafts(parsed.rows), []);
    expect(check!.content).toMatchObject(card());
    expect(blankKey(check!.content!)).toBe('assertCountEqual');
  });
});

describe('showing blanks', () => {
  it('shows a blank alone on a line as underscores, not a divider', () => {
    expect(renderMarkdown('Fill in:\n\n_____')).toContain('<p>_____</p>');
    expect(renderMarkdown('a\n\n---\n\nb')).toContain('<hr>');
  });

  it('keeps the blank in excerpts and still drops emphasis', () => {
    expect(plainExcerpt('Use `_____` for **bold** and _this_')).toBe('Use _____ for bold and this');
  });

  it('gives assistants an example that works', () => {
    const prompt = buildAssistantPrompt({ material: '', topic: '', count: 5 });
    const read = (field: string) => JSON.parse(new RegExp(`^  "${field}": (".*")$`, 'm').exec(prompt)![1]!) as string;
    expect(blankKey({ question: read('question'), answer: read('answer'), choices: null })).toBe('yield');
  });
});
