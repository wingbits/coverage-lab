// A chart title that explains itself: dotted underline, the explanation as hover
// text, and a click or tap shows it under the title (phones have no hover).

import { useState, type ReactNode } from "react";

export function useExplain(id: string, text: string) {
  const [open, setOpen] = useState(false);
  const bodyId = `${id}-explain`;
  return {
    /** The title's text, as a button that shows or hides the explanation. */
    title: (label: ReactNode) => (
      <button type="button" className="explained" aria-expanded={open} aria-controls={bodyId} title={text} onClick={() => setOpen((o) => !o)}>
        {label}
      </button>
    ),
    /** The explanation, while shown. */
    body: open ? (
      <p className="explain" id={bodyId}>
        {text}
      </p>
    ) : null,
  };
}
