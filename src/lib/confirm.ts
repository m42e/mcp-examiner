import { useSyncExternalStore } from "react";

export type Question = {
  title: string;
  message?: string;
  /** Label of the button that confirms, such as "Delete". */
  action: string;
};

type PendingQuestion = Question & { answer: (confirmed: boolean) => void };

let pending: PendingQuestion | null = null;
let notify: () => void = () => undefined;

function setPending(question: PendingQuestion | null) {
  pending = question;
  notify();
}

/**
 * Asks the user and resolves to the answer. `window.confirm` cannot be used:
 * Tauri replaces it with a function that returns a promise, which is truthy
 * before there is an answer.
 */
export function confirmAction(question: Question): Promise<boolean> {
  pending?.answer(false);
  return new Promise((resolve) => {
    setPending({
      ...question,
      answer: (confirmed) => {
        setPending(null);
        resolve(confirmed);
      },
    });
  });
}

export function usePendingQuestion() {
  return useSyncExternalStore(
    (listener) => {
      notify = listener;
      return () => { notify = () => undefined; };
    },
    () => pending,
  );
}
