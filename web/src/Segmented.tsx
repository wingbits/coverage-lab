// A row of options where one is chosen: a radio group. Tab reaches the chosen
// option; the arrow keys then move to the next or previous one and choose it,
// wrapping round at the ends; Home and End go to the first and last.

import { useId, type KeyboardEvent } from "react";

export function Segmented<T extends string | number>(props: {
  label: string;
  value: T;
  /** ariaLabel: what a screen reader says, when the label leans on text around it ("10" for "10 minutes"). */
  options: readonly { value: T; label: string; ariaLabel?: string }[];
  onChange: (v: T) => void;
  /** Keep the label for screen readers only, e.g. when the text around it already says what it is. */
  hideLabel?: boolean;
  /** A short explanation, shown on mouse over. */
  title?: string;
}) {
  const { options, value, onChange } = props;
  const chosen = options.findIndex((o) => o.value === value);
  const helpId = useId();
  // With nothing chosen (a custom Timeline window, say), Tab lands on the first.
  const tabStop = chosen >= 0 ? chosen : 0;

  const onKey = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    const n = options.length;
    let next: number;
    switch (e.key) {
      case "ArrowRight":
      case "ArrowDown":
        next = (i + 1) % n;
        break;
      case "ArrowLeft":
      case "ArrowUp":
        next = (i - 1 + n) % n;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = n - 1;
        break;
      default:
        return;
    }
    e.preventDefault();
    onChange(options[next]!.value);
    (e.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
  };

  return (
    <div className="seg" role="radiogroup" aria-label={props.label} title={props.title} aria-describedby={props.title ? helpId : undefined}>
      {/* The mouse-over explanation, for screen readers and keyboard users too. */}
      {props.title && (
        <span className="visually-hidden" id={helpId}>
          {props.title}
        </span>
      )}
      <span className={props.hideLabel ? "visually-hidden" : undefined} aria-hidden="true">{props.label}</span>
      <span className="opts">
        {options.map((o, i) => (
          <button
            key={String(o.value)}
            type="button"
            role="radio"
            aria-checked={i === chosen}
            aria-label={o.ariaLabel}
            tabIndex={i === tabStop ? 0 : -1}
            onClick={() => onChange(o.value)}
            onKeyDown={(e) => onKey(e, i)}
          >
            {o.label}
          </button>
        ))}
      </span>
    </div>
  );
}
