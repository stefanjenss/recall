// Fill-in-the-blank cards. There is no card type for these: a card is one when
// its text follows a convention, so existing content, exports, backups, and
// sync carry it unchanged (docs/DATA.md, "Fill-in-the-blank cards").

import { charCount, LIMITS } from './limits';
import type { CardChoices, CardContent } from './types';

/** What stands for the missing text in a question: exactly five underscores. */
export const BLANK = '_____';

export type BlankSource = Pick<CardContent, 'question' | 'answer' | 'choices'>;

/** The first line of an answer when it is nothing but one inline code span. */
const KEY_LINE = /^`([^`\r\n]*)`(?=\r?\n|$)/;

export interface BlankDiagnosis {
  /** The text that fills the blank, or null when the card isn't a working fill-in-the-blank card. */
  key: string | null;
  /** The question has five or more underscores in a row, so a blank was probably meant. */
  hasMarker: boolean;
  /** What keeps the card from being fill in the blank. Empty exactly when `key` is set. */
  problems: string[];
}

/** The answer's first-line key as written, before any check on it. */
export function rawBlankKey(answer: string): string {
  return KEY_LINE.exec(answer)?.[1] ?? '';
}

export function diagnoseBlank({ question, answer, choices }: BlankSource): BlankDiagnosis {
  const problems: string[] = [];
  const markers = question.match(/_{5,}/g) ?? [];
  if (markers.length === 0) problems.push('The question has no blank. Mark it with five underscores.');
  else if (markers.length > 1) problems.push(`The question has ${markers.length} blanks. Use only one.`);
  else if (markers[0] !== BLANK) {
    problems.push(`The blank is ${markers[0]!.length} underscores long. It must be exactly five.`);
  }

  const key = rawBlankKey(answer);
  if (key.trim() === '') {
    problems.push('The answer’s first line must be only the missing text, in backticks.');
  } else {
    if (key !== key.trim()) problems.push('The missing text has a space at the start or end.');
    if (charCount(key) > LIMITS.choice) problems.push(`The missing text is over ${LIMITS.choice} characters.`);
    // Options are trimmed when saved, so a stray space is reported once, above.
    if (choices && choices.correct !== key.trim()) {
      problems.push(`The correct option (“${choices.correct}”) isn’t the same as the missing text (“${key.trim()}”).`);
      if (choices.distractors.includes(key.trim())) problems.push('The missing text is also one of the wrong options.');
    }
  }
  return { key: problems.length === 0 ? key : null, hasMarker: markers.length > 0, problems };
}

/** The text that fills the card's blank, or null for an ordinary card. */
export function blankKey(card: BlankSource): string | null {
  return diagnoseBlank(card).key;
}

export type BlankResult = 'correct' | 'incorrect' | 'unanswered';

/** Exact match after trimming the ends: case, punctuation, and inner spaces all count. */
export function checkBlank(response: string, key: string): BlankResult {
  const text = response.trim();
  if (!text) return 'unanswered';
  return text === key ? 'correct' : 'incorrect';
}

// ---- Authoring ----

/**
 * Put `key` on the answer's first line, leaving the explanation as it is. An
 * empty key removes the line. Backticks can't be part of a key, so they're dropped.
 */
export function withBlankKey(answer: string, key: string): string {
  const clean = key.replace(/[`\r\n]/g, '');
  const line = KEY_LINE.exec(answer);
  if (!clean) return line ? answer.slice(line[0].length).replace(/^(\r?\n){1,2}/, '') : answer;
  if (line) return `\`${clean}\`${answer.slice(line[0].length)}`;
  return answer ? `\`${clean}\`\n\n${answer}` : `\`${clean}\``;
}

/**
 * The multiple-choice correct option after the key changes from `before` to
 * `after`. It follows the key only while the two agree; an option that says
 * something else is the learner's to change.
 */
export function followBlankKey<T extends CardChoices>(choices: T, before: string, after: string): T {
  const inUse = choices.correct.trim() !== '' || choices.distractors.some((d) => d.trim() !== '');
  return inUse && choices.correct.trim() === before.trim() ? { ...choices, correct: after } : choices;
}

/** Whether `index` is inside a fenced code block or an open inline code span. */
function insideCode(text: string, index: number): boolean {
  const lines = text.slice(0, index).split('\n');
  const current = lines.pop() ?? '';
  let fence: string | null = null;
  for (const line of lines) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!mark) continue;
    if (fence === null) fence = mark;
    else if (mark[0] === fence[0] && mark.length >= fence.length) fence = null;
  }
  return fence !== null || (current.match(/`/g) ?? []).length % 2 === 1;
}

/** Replace the selection with a blank: inline code in prose, bare underscores inside code. */
export function insertBlank(question: string, start: number, end: number): { question: string; cursor: number } {
  const marker = insideCode(question, start) ? BLANK : `\`${BLANK}\``;
  return { question: question.slice(0, start) + marker + question.slice(end), cursor: start + marker.length };
}
