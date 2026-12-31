import { useId, useRef, useState, type ReactNode } from 'react';
import { BLANK, diagnoseBlank, followBlankKey, insertBlank, rawBlankKey, withBlankKey } from '../../domain/blank';
import { charCount, LIMITS, MAX_DISTRACTORS, type CardField, type FieldError } from '../../domain/limits';
import { CARD_KINDS, KIND_DESCRIPTIONS, KIND_LABELS, type CardContent, type CardKind } from '../../domain/types';
import { CharCount, Markdown, OptionText } from './common';

export interface ChoiceFormValues {
  correct: string;
  /** At least three fields; more only when imported content had more (validation then asks to remove some). */
  distractors: string[];
}

export interface CardFormValues {
  topic: string;
  question: string;
  answer: string;
  kind: string;
  source: string;
  /** Left blank, the card has no options; validation turns blank options into `null`. */
  choices: ChoiceFormValues;
}

const blankDistractors = () => Array.from({ length: MAX_DISTRACTORS }, () => '');

export const EMPTY_CARD_FORM: CardFormValues = {
  topic: '',
  question: '',
  answer: '',
  kind: 'recall',
  source: '',
  choices: { correct: '', distractors: blankDistractors() },
};

export function formValuesFrom(content: Partial<Record<keyof CardContent, unknown>>): CardFormValues {
  const s = (v: unknown) => (v === undefined || v === null ? '' : typeof v === 'string' ? v : String(v));
  const kind = s(content.kind).trim().toLowerCase();
  const raw = content.choices;
  const choices = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const distractors = Array.isArray(choices.distractors) ? choices.distractors.map(s) : [];
  return {
    topic: s(content.topic),
    question: s(content.question),
    answer: s(content.answer),
    kind: kind || 'recall',
    source: s(content.source),
    choices: {
      correct: s(choices.correct),
      distractors: [...distractors, ...blankDistractors()].slice(0, Math.max(MAX_DISTRACTORS, distractors.length)),
    },
  };
}

function hasAnyChoice(c: ChoiceFormValues): boolean {
  return c.correct.trim() !== '' || c.distractors.some((d) => d.trim() !== '');
}

/** The fill-in-the-blank state of a form, which may not be a valid card yet. */
function diagnoseForm({ question, answer, choices }: CardFormValues) {
  return diagnoseBlank({
    question,
    answer,
    choices: hasAnyChoice(choices)
      ? { correct: choices.correct.trim(), distractors: choices.distractors.map((d) => d.trim()).filter(Boolean) }
      : null,
  });
}

export function CardFields({
  values,
  onChange,
  errors,
  topics,
  showErrors = true,
}: {
  values: CardFormValues;
  onChange: (next: CardFormValues) => void;
  errors: FieldError[];
  topics: string[];
  showErrors?: boolean;
}) {
  const id = useId();
  const [preview, setPreview] = useState(false);
  const [showChoices, setShowChoices] = useState(() => hasAnyChoice(values.choices));
  const blank = diagnoseForm(values);
  const [showBlank, setShowBlank] = useState(blank.hasMarker);
  const questionInput = useRef<HTMLTextAreaElement>(null);
  /** Until the learner has been in the question there's no cursor of theirs to use, so a blank goes at the end. */
  const questionVisited = useRef(false);
  const errorFor = (field: CardField) => (showErrors ? errors.find((e) => e.field === field)?.message : undefined);
  const set = (field: Exclude<keyof CardFormValues, 'choices'>) => (e: { target: { value: string } }) =>
    onChange({ ...values, [field]: e.target.value });
  const choiceErrors = showErrors ? errors.filter((e) => e.field === 'choices') : [];
  const choicesOpen = showChoices || choiceErrors.length > 0;
  const setChoices = (patch: Partial<ChoiceFormValues>) => onChange({ ...values, choices: { ...values.choices, ...patch } });
  const missingText = rawBlankKey(values.answer);
  const blankStarted = blank.hasMarker || missingText !== '';

  /** The form with new missing text: the answer's first line, and the correct option if it agreed until now. */
  const withKey = (form: CardFormValues, text: string): CardFormValues => {
    const answer = withBlankKey(form.answer, text);
    return { ...form, answer, choices: followBlankKey(form.choices, rawBlankKey(form.answer), rawBlankKey(answer)) };
  };

  function addBlank() {
    const length = values.question.length;
    // A textarea keeps its selection after it loses focus.
    const el = questionVisited.current ? questionInput.current : null;
    const start = el?.selectionStart ?? length;
    const end = el?.selectionEnd ?? length;
    const selected = values.question.slice(start, end);
    const { question, cursor } = insertBlank(values.question, start, end);
    const next = { ...values, question };
    // Blanking out a selected word makes that word the missing text, unless there already is some.
    onChange(selected.trim() && !/[`\r\n]/.test(selected) && !missingText ? withKey(next, selected.trim()) : next);
    window.setTimeout(() => {
      questionInput.current?.focus();
      questionInput.current?.setSelectionRange(cursor, cursor);
    }, 0);
  }

  const choiceCount = hasAnyChoice(values.choices) ? 1 + values.choices.distractors.filter((d) => d.trim() !== '').length : 0;
  const knownKind = (CARD_KINDS as readonly string[]).includes(values.kind);

  const field = (
    name: CardField,
    label: string,
    control: (props: { id: string; 'aria-invalid'?: true; 'aria-describedby'?: string }) => ReactNode,
    /** `hint` sits above the control; `note` sits below it, so a field beside another keeps its control level. */
    opts: { hint?: string; note?: string; limit?: number; value?: string } = {},
  ) => {
    const err = errorFor(name);
    const controlId = `${id}-${name}`;
    const describedBy = [
      opts.hint ? `${controlId}-hint` : '',
      opts.note ? `${controlId}-note` : '',
      err ? `${controlId}-error` : '',
    ]
      .filter(Boolean)
      .join(' ');
    return (
      <div className={`field${err ? ' has-error' : ''}`}>
        <div className="field__label-row">
          <label htmlFor={controlId} className="field__label">
            {label}
          </label>
          {opts.limit !== undefined && opts.value !== undefined ? (
            <CharCount count={charCount(opts.value)} limit={opts.limit} />
          ) : null}
        </div>
        {opts.hint ? (
          <p id={`${controlId}-hint`} className="field__hint">
            {opts.hint}
          </p>
        ) : null}
        {control({
          id: controlId,
          ...(err ? { 'aria-invalid': true as const } : {}),
          ...(describedBy ? { 'aria-describedby': describedBy } : {}),
        })}
        {opts.note ? (
          <p id={`${controlId}-note`} className="field__hint">
            {opts.note}
          </p>
        ) : null}
        {err ? (
          <p id={`${controlId}-error`} className="field__error">
            {err}
          </p>
        ) : null}
      </div>
    );
  };

  return (
    <div className="card-fields">
      <div className="card-fields__row">
        {field(
          'topic',
          'Topic',
          (p) => (
            <>
              <input
                {...p}
                type="text"
                value={values.topic}
                onChange={set('topic')}
                list={`${id}-topics`}
                placeholder="General"
                autoComplete="off"
              />
              <datalist id={`${id}-topics`}>
                {topics.map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
            </>
          ),
          { limit: LIMITS.topic, value: values.topic },
        )}
        {field(
          'kind',
          'Kind',
          (p) => (
            // Names only: with its description too, the chosen kind was cut off wherever Kind sits beside Topic.
            <select {...p} value={values.kind} onChange={set('kind')}>
              {!knownKind ? <option value={values.kind}>Unknown: {values.kind}</option> : null}
              {CARD_KINDS.map((k) => (
                <option key={k} value={k}>
                  {KIND_LABELS[k]}
                </option>
              ))}
            </select>
          ),
          { note: knownKind ? `${KIND_DESCRIPTIONS[values.kind as CardKind]}.` : undefined },
        )}
      </div>
      {field(
        'question',
        'Question',
        (p) => (
          <textarea
            {...p}
            ref={questionInput}
            rows={3}
            value={values.question}
            onChange={set('question')}
            onFocus={() => {
              questionVisited.current = true;
            }}
          />
        ),
        {
          hint: 'One focused learning objective. Markdown works: lists, `inline code`, and fenced code blocks.',
          limit: LIMITS.question,
          value: values.question,
        },
      )}
      <div className="card-fields__blank">
        <button
          type="button"
          className="button button--quiet"
          aria-expanded={showBlank}
          aria-controls={`${id}-blank`}
          onClick={() => setShowBlank((v) => !v)}
        >
          {showBlank ? 'Hide fill in the blank' : 'Fill in the blank'}
          <span className="muted"> · {blank.key !== null ? 'ready' : blank.hasMarker ? 'needs a fix' : 'optional'}</span>
        </button>
        {showBlank ? (
          <fieldset id={`${id}-blank`} className="choice-fields" aria-describedby={`${id}-blank-hint`}>
            <legend className="field__label">Fill in the blank</legend>
            <p id={`${id}-blank-hint`} className="field__hint">
              Put one blank in the question, or select a word there and insert a blank over it. The missing text is kept in
              backticks on the answer’s first line. For an ordinary card, start the answer with anything else.
            </p>
            <button type="button" className="button button--secondary" onClick={addBlank}>
              Insert blank
            </button>
            <div className="field">
              <div className="field__label-row">
                <label htmlFor={`${id}-blank-key`} className="field__label">
                  Missing text
                </label>
                <CharCount count={charCount(missingText)} limit={LIMITS.choice} />
              </div>
              <input
                id={`${id}-blank-key`}
                type="text"
                className="card-fields__key"
                value={missingText}
                onChange={(e) => onChange(withKey(values, e.target.value))}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-describedby={`${id}-blank-status`}
              />
            </div>
            <div id={`${id}-blank-status`} role="status">
              {blank.key !== null ? (
                <p>
                  <span aria-hidden="true">✓ </span>Ready. Practice will ask for <code>{blank.key}</code>, matched exactly.
                </p>
              ) : blankStarted ? (
                <>
                  <p>Until this is fixed, it’s an ordinary card:</p>
                  <ul>
                    {blank.problems.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                </>
              ) : (
                <p>
                  No blank yet. The question marks it with five underscores: <code>{BLANK}</code>
                </p>
              )}
            </div>
            {missingText.trim() && values.choices.correct.trim() && values.choices.correct.trim() !== missingText.trim() ? (
              <button
                type="button"
                className="button button--secondary"
                onClick={() => setChoices({ correct: missingText.trim() })}
              >
                Replace the correct option with the missing text
              </button>
            ) : null}
          </fieldset>
        ) : null}
      </div>
      {field(
        'answer',
        'Answer',
        (p) => (
          <textarea {...p} rows={6} value={values.answer} onChange={set('answer')} />
        ),
        {
          hint: 'State the key idea first, then a short example if it helps.',
          limit: LIMITS.answer,
          value: values.answer,
        },
      )}
      {field(
        'source',
        'Source (optional)',
        (p) => (
          <input {...p} type="text" value={values.source} onChange={set('source')} />
        ),
        {
          hint: 'A citation or URL. Leave empty for your own notes or generated examples.',
          limit: LIMITS.source,
          value: values.source,
        },
      )}
      <div className="card-fields__choices">
        <button
          type="button"
          className="button button--quiet"
          aria-expanded={choicesOpen}
          aria-controls={`${id}-choices`}
          onClick={() => setShowChoices((v) => !v)}
        >
          {choicesOpen ? 'Hide multiple-choice options' : 'Multiple-choice options'}
          <span className="muted"> · {choiceCount > 0 ? `${choiceCount} options` : 'optional'}</span>
        </button>
        {choicesOpen ? (
          <fieldset
            id={`${id}-choices`}
            className={`choice-fields${choiceErrors.length ? ' has-error' : ''}`}
            aria-describedby={[`${id}-choices-hint`, choiceErrors.length ? `${id}-choices-error` : ''].filter(Boolean).join(' ')}
          >
            <legend className="field__label">Multiple-choice options</legend>
            <p id={`${id}-choices-hint`} className="field__hint">
              Used by Quick check. Give a one-line correct option and up to {MAX_DISTRACTORS} plausible wrong ones of a similar
              length. Leave all blank to keep this card recall-only.
            </p>
            <ChoiceInput
              id={`${id}-choice-correct`}
              label="Correct option"
              value={values.choices.correct}
              invalid={choiceErrors.length > 0}
              onChange={(correct) => setChoices({ correct })}
            />
            {values.choices.distractors.map((d, i) => (
              <ChoiceInput
                key={i}
                id={`${id}-choice-wrong-${i}`}
                label={`Wrong option ${i + 1}`}
                value={d}
                invalid={choiceErrors.length > 0}
                onChange={(next) => setChoices({ distractors: values.choices.distractors.map((x, j) => (j === i ? next : x)) })}
              />
            ))}
            {choiceErrors.length ? (
              <div id={`${id}-choices-error`}>
                {choiceErrors.map((e) => (
                  <p key={e.message} className="field__error">
                    {e.message}
                  </p>
                ))}
              </div>
            ) : null}
          </fieldset>
        ) : null}
      </div>
      <div className="card-fields__preview">
        <button type="button" className="button button--quiet" aria-expanded={preview} onClick={() => setPreview((p) => !p)}>
          {preview ? 'Hide preview' : 'Preview formatting'}
        </button>
        {preview ? (
          <div className="card-preview">
            <p className="eyebrow">Question</p>
            {values.question.trim() ? (
              <Markdown source={values.question} className="card-preview__question" />
            ) : (
              <p className="muted">Nothing yet.</p>
            )}
            <p className="eyebrow">Answer</p>
            {values.answer.trim() ? (
              <Markdown source={values.answer} className="card-preview__answer" />
            ) : (
              <p className="muted">Nothing yet.</p>
            )}
            {choiceCount > 0 ? (
              <>
                <p className="eyebrow">Options</p>
                <ul className="card-preview__choices">
                  {[values.choices.correct, ...values.choices.distractors]
                    .filter((o) => o.trim() !== '')
                    .map((o, i) => (
                      <li key={i}>
                        <OptionText source={o.trim()} />
                        {i === 0 && values.choices.correct.trim() ? <span className="muted"> (correct)</span> : null}
                      </li>
                    ))}
                </ul>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ChoiceInput({
  id,
  label,
  value,
  invalid,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  invalid: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <div className="field">
      <div className="field__label-row">
        <label htmlFor={id} className="field__label">
          {label}
        </label>
        <CharCount count={charCount(value)} limit={LIMITS.choice} />
      </div>
      <textarea
        id={id}
        rows={2}
        className="choice-fields__input"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        {...(invalid ? { 'aria-invalid': true as const } : {})}
      />
    </div>
  );
}
