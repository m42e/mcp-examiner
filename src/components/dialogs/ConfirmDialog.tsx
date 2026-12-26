import { useEffect } from "react";
import { usePendingQuestion } from "../../lib/confirm";

/** Shows the question of `confirmAction`. Rendered once, above other dialogs. */
export function ConfirmDialog() {
  const question = usePendingQuestion();

  useEffect(() => {
    if (!question) return;
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      // The dialog below must stay open.
      event.stopPropagation();
      event.preventDefault();
      question?.answer(false);
    }
    document.addEventListener("keydown", dismissOnEscape, true);
    return () => document.removeEventListener("keydown", dismissOnEscape, true);
  }, [question]);

  if (!question) return null;
  return (
    <div className="dialog-backdrop" role="presentation">
      <section className="resolution-dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title">
        <div className="confirm-copy">
          <h2 id="confirm-title">{question.title}</h2>
          {question.message && <p>{question.message}</p>}
        </div>
        <footer className="dialog-footer">
          <button className="text-button" type="button" autoFocus onClick={() => question.answer(false)}>Cancel</button>
          <button className="primary-button" type="button" onClick={() => question.answer(true)}>{question.action}</button>
        </footer>
      </section>
    </div>
  );
}
