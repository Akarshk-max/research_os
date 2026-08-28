import React from "react";
import { useDraft } from "./draft";

/* Text fields backed by the database but owned locally while being edited.
   See draft.ts for why. Mount these with a key that includes the record id and
   the field name, so switching records flushes the old field and starts clean. */

interface TextareaProps {
  value: string;
  onCommit: (v: string) => void;
  rows?: number;
  placeholder?: string;
  className?: string;
}

export function DraftTextarea({ value, onCommit, rows = 2, placeholder, className }: TextareaProps){
  const d = useDraft(value, onCommit);
  return (
    <textarea
      className={className}
      rows={rows}
      placeholder={placeholder}
      value={d.value}
      onChange={e => d.onChange(e.target.value)}
      onBlur={d.onBlur}
    />
  );
}

interface InputProps {
  value: string;
  onCommit: (v: string) => void;
  placeholder?: string;
  className?: string;
}

export function DraftInput({ value, onCommit, placeholder, className }: InputProps){
  const d = useDraft(value, onCommit);
  return (
    <input
      className={className}
      placeholder={placeholder}
      value={d.value}
      onChange={e => d.onChange(e.target.value)}
      onBlur={d.onBlur}
    />
  );
}
