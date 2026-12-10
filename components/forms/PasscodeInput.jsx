"use client";

import { useEffect, useRef, useState } from "react";
import { Eye, EyeOff } from "lucide-react";

import { cx } from "@/components/ui";

/**
 * Digit boxes for a passcode or a text code.
 *
 * One real input sits over the boxes, so the phone shows its number pad
 * (inputMode numeric, pattern [0-9]*), paste and SMS autofill work, and a
 * screen reader hears one field. Only digits are kept; the moment the last
 * box is filled, `onComplete` runs: there is no button to press.
 *
 * `masked`: dots instead of digits, with a show/hide button.
 * `shake`: change it (e.g. a counter) to shake the boxes after a wrong try.
 */
export default function PasscodeInput({
  id, length = 5, value, onChange, onComplete, masked = true, disabled = false, autoFocus = true,
  autoComplete = "current-password", label, describedBy, shake = 0, invalid = false,
}) {
  const ref = useRef(null);
  const [focused, setFocused] = useState(false);
  const [show, setShow] = useState(false);
  const [shaking, setShaking] = useState(false);
  const fired = useRef("");

  useEffect(() => {
    if (!shake) return;
    setShaking(true);
    const t = setTimeout(() => setShaking(false), 450);
    ref.current?.focus();
    return () => clearTimeout(t);
  }, [shake]);

  useEffect(() => {
    if (autoFocus && !disabled) ref.current?.focus();
  }, [autoFocus, disabled]);

  // Fire once per completed value (not again on re-render).
  useEffect(() => {
    if (value.length === length && fired.current !== value && !disabled) {
      fired.current = value;
      onComplete?.(value);
    }
    if (value.length < length) fired.current = "";
  }, [value, length, disabled, onComplete]);

  const hidden = masked && !show;

  return (
    <div className="flex items-center gap-2">
      <div className={cx("relative inline-flex gap-2 sm:gap-2.5", shaking && "animate-shake")} onClick={() => ref.current?.focus()}>
        {Array.from({ length }, (_, i) => {
          const ch = value[i];
          const current = focused && (i === value.length || (i === length - 1 && value.length === length));
          return (
            <span
              key={i}
              aria-hidden
              className={cx(
                "grid h-14 w-12 place-items-center rounded-xl border-2 bg-surface text-[26px] font-bold tabular-nums transition-colors sm:h-16 sm:w-14",
                invalid ? "border-danger" : current ? "border-brand-600 ring-4 ring-brand-100" : ch ? "border-brand-300" : "border-line",
                disabled && "opacity-60",
              )}
            >
              {ch ? (hidden ? <span className="size-3.5 rounded-full bg-ink" /> : ch) : current ? <span className="h-7 w-0.5 animate-pulse bg-brand-600" /> : null}
            </span>
          );
        })}
        <input
          ref={ref}
          id={id}
          type="text"
          inputMode="numeric"
          pattern="[0-9]*"
          enterKeyHint="done"
          autoComplete={autoComplete}
          autoCorrect="off"
          spellCheck={false}
          maxLength={length}
          value={value}
          disabled={disabled}
          aria-label={label}
          aria-describedby={describedBy}
          aria-invalid={invalid || undefined}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, length))}
          // Over the boxes, invisible, but a real field: taps land here.
          className="absolute inset-0 h-full w-full cursor-text rounded-xl bg-transparent text-[16px] text-transparent caret-transparent opacity-0 outline-none selection:bg-transparent"
          style={hidden ? { WebkitTextSecurity: "disc" } : undefined}
        />
      </div>
      {masked && (
        <button
          type="button"
          onClick={() => { setShow((s) => !s); ref.current?.focus(); }}
          className="grid size-11 shrink-0 place-items-center rounded-full text-ink-muted hover:bg-surface-alt hover:text-ink"
          aria-label={show ? "Hide passcode" : "Show passcode"}
          aria-pressed={show}
        >
          {show ? <EyeOff aria-hidden className="size-5" /> : <Eye aria-hidden className="size-5" />}
        </button>
      )}
    </div>
  );
}
