"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, KeyRound, Loader2, LockKeyhole, MessageSquareText, ShieldCheck } from "lucide-react";

import { Alert, Card, Field, cx } from "@/components/ui";
import { useT } from "@/lib/i18n/client";
import { api } from "@/components/forms/api";
import { preloadCaptcha } from "@/components/forms/captcha";
import PasscodeInput from "@/components/forms/PasscodeInput";
import { PASSCODE_LENGTH, passcodeProblem, lockWords } from "@/lib/passcode-rules";

/**
 * Member sign-in: the phone number they registered with, then their 5-digit
 * passcode. The boxes send themselves the moment the fifth digit is typed.
 *
 * First time (no passcode yet) or "Forgot passcode": a text code proves the
 * phone, then they choose a passcode and type it again to confirm.
 *
 * Steps: phone → passcode
 *        phone → code → create → confirm   (first time, or reset)
 */
export default function MemberSignInForm({ demo, initialPhone = "" }) {
  const t = useT();
  const router = useRouter();
  const [step, setStep] = useState("phone");
  const [phone, setPhone] = useState(initialPhone);
  const [info, setInfo] = useState(null); // { display, masked, reason }
  const [value, setValue] = useState("");
  const [first, setFirst] = useState("");
  const [shake, setShake] = useState(0);
  const [wait, setWait] = useState(0);
  const [locked, setLocked] = useState(0);
  const [left, setLeft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [coordinator, setCoordinator] = useState(false);
  const [entering, setEntering] = useState(false);
  useEffect(preloadCaptcha, []);

  // Resend countdown and lock countdown, one tick a second.
  useEffect(() => {
    if (wait <= 0 && locked <= 0) return;
    const id = setTimeout(() => {
      setWait((w) => Math.max(0, w - 1));
      setLocked((l) => Math.max(0, l - 1));
    }, 1000);
    return () => clearTimeout(id);
  }, [wait, locked]);

  const go = (next) => {
    setStep(next);
    setValue("");
    setError(null);
    setShake(0);
  };

  const wrong = (message) => {
    setError(message);
    setValue("");
    setShake((n) => n + 1);
  };

  const signedIn = () => {
    setEntering(true);
    router.push("/workspace");
    router.refresh();
  };

  async function start(e) {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    setCoordinator(false);
    const r = await api("/auth/member", { method: "POST", body: { phone }, captcha: "member_signin" });
    setBusy(false);
    if (!r.ok) {
      if (r.data.retryAfter) setWait(r.data.retryAfter);
      if (r.data.coordinator) return setCoordinator(true);
      return setError(r.error);
    }
    setInfo(r.data);
    setLeft(null);
    if (r.data.next === "passcode") {
      setLocked(r.data.locked ?? 0);
      return go("passcode");
    }
    setWait(r.data.retryAfter ?? 30);
    go("code");
  }

  async function forgot() {
    setBusy(true);
    setError(null);
    const r = await api("/auth/member", { method: "POST", body: { phone, forgot: true }, captcha: "member_signin" });
    setBusy(false);
    if (!r.ok) {
      if (r.data.retryAfter) setWait(r.data.retryAfter);
      return setError(r.error);
    }
    setInfo(r.data);
    setWait(r.data.retryAfter ?? 30);
    go("code");
  }

  const checkPasscode = useCallback(async (passcode) => {
    setBusy(true);
    setError(null);
    const r = await api("/auth/member", { method: "POST", body: { phone, passcode } });
    if (r.ok) return signedIn();
    setBusy(false);
    if (r.data.locked) {
      setLocked(r.data.locked);
      setValue("");
      return setError(null);
    }
    if (r.data.setup) return forgot();
    setLeft(r.data.left ?? null);
    wrong(r.error);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone]);

  const checkCode = useCallback(async (code) => {
    setBusy(true);
    setError(null);
    const r = await api("/auth/member", { method: "POST", body: { phone, code } });
    setBusy(false);
    if (!r.ok) {
      if (r.data.expired) setWait(0);
      return wrong(r.error);
    }
    setLocked(0);
    go("create");
  }, [phone]);

  const chosen = useCallback((passcode) => {
    const problem = passcodeProblem(passcode, phone);
    if (problem) return wrong(problem);
    setFirst(passcode);
    go("confirm");
  }, [phone]);

  const confirmed = useCallback(async (again) => {
    if (again !== first) {
      setFirst("");
      setStep("create");
      return wrong("The two passcodes don't match. Choose your passcode again.");
    }
    setBusy(true);
    setError(null);
    const r = await api("/auth/member", { method: "POST", body: { newPasscode: again } });
    if (r.ok) return signedIn();
    setBusy(false);
    if (r.data.restart) {
      setInfo(null);
      go("phone");
      return setError(r.error);
    }
    setFirst("");
    setStep("create");
    wrong(r.error);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [first]);

  const reset = info?.reason === "reset";
  const setupSteps = ["code", "create", "confirm"];
  const stepNo = setupSteps.indexOf(step);

  const back = (
    <button type="button" className="btn btn-ghost btn-sm -ml-2" disabled={busy} onClick={() => { setInfo(null); setFirst(""); go("phone"); }}>
      <ArrowLeft aria-hidden className="size-4" /> {t("Change number")}
    </button>
  );

  return (
    <div className="space-y-6">
      <Card className="p-5 sm:p-8">
        {coordinator && (
          <Alert tone="info" title={t("This number has a coordinator account")} className="mb-5">
            <p>{t("Coordinators and the Super Admin sign in with their password.")}</p>
            <Link href={`/signin?login=${encodeURIComponent(phone)}`} className="btn btn-primary mt-3 h-10 min-h-10 px-4 text-[14px]">
              {t("Continue to coordinator sign in")}
            </Link>
          </Alert>
        )}

        {step === "phone" && (
          <form onSubmit={start} className="space-y-5">
            {error && <Alert tone="danger">{t(error)}</Alert>}
            <Field id="m-phone" label={t("Phone number you registered with")} hint={t("Enter it exactly as you did when you registered.")}>
              {(aria) => (
                <input {...aria} type="tel" inputMode="tel" autoComplete="tel-national" className="input" placeholder="0803 123 4567" value={phone} onChange={(e) => { setPhone(e.target.value); setCoordinator(false); }} required autoFocus={!initialPhone} />
              )}
            </Field>
            <button type="submit" className="btn btn-primary w-full" disabled={busy || !phone.trim()}>
              {busy ? <Loader2 aria-hidden className="size-5 animate-spin" /> : <ArrowRight aria-hidden className="size-5" />}
              {t("Continue")}
            </button>
          </form>
        )}

        {step === "passcode" && (
          <div className="space-y-5">
            <div>
              <p className="text-[14px] text-ink-muted">{t("Signing in as")} <span className="font-semibold text-ink">{info?.display}</span></p>
              <h2 className="mt-1 text-xl font-bold tracking-tight">{locked > 0 ? t("Your account is locked") : t("Enter your passcode")}</h2>
            </div>

            {locked > 0 ? (
              <div className="rounded-xl border border-warning/40 bg-warning-bg p-4" role="status">
                <p className="flex items-center gap-2 font-semibold"><LockKeyhole aria-hidden className="size-5 shrink-0" /> {t("Too many wrong passcodes.")}</p>
                <p className="mt-1 text-[14px]">{t("For your safety, sign-in is paused for {time}. Or reset your passcode with a code we text to {n} and you're back in now.", { time: lockWords(locked), n: info?.masked })}</p>
                {error && <p role="alert" className="mt-2 text-[14px] font-semibold text-danger">{t(error)}</p>}
                <button type="button" className="btn btn-primary mt-3" disabled={busy || wait > 0} onClick={forgot}>
                  {busy ? <Loader2 aria-hidden className="size-5 animate-spin" /> : <MessageSquareText aria-hidden className="size-5" />}
                  {wait > 0 ? t("Send code again in {n}s", { n: wait }) : t("Reset my passcode")}
                </button>
              </div>
            ) : (
              <>
                <PasscodeInput
                  id="m-passcode"
                  label={t("5-digit passcode")}
                  describedBy="m-passcode-help"
                  value={value}
                  onChange={(v) => { setValue(v); if (error) setError(null); }}
                  onComplete={checkPasscode}
                  disabled={busy || entering}
                  shake={shake}
                  invalid={Boolean(error)}
                />
                <p id="m-passcode-help" className={cx("min-h-5 text-[14px]", error ? "font-semibold text-danger" : "text-ink-muted")} aria-live="assertive">
                  {busy || entering
                    ? <span className="inline-flex items-center gap-2 text-ink-muted"><Loader2 aria-hidden className="size-4 animate-spin" /> {entering ? t("Signing you in…") : t("Checking…")}</span>
                    : error ? t(error) : t("Type your 5 numbers. You'll go in as soon as the last one is typed.")}
                </p>
                {left === 1 && !error && <p className="text-[13px] font-semibold text-warning">{t("1 try left before your account is locked for 1 hour.")}</p>}
              </>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4">
              {back}
              {locked <= 0 && (
                <button type="button" className="btn btn-ghost btn-sm text-brand-800" disabled={busy || wait > 0} onClick={forgot}>
                  <KeyRound aria-hidden className="size-4" /> {wait > 0 ? t("Send code again in {n}s", { n: wait }) : t("Forgot passcode?")}
                </button>
              )}
            </div>
          </div>
        )}

        {stepNo >= 0 && (
          <div className="space-y-5">
            <div>
              <ol className="mb-4 flex items-center gap-2" aria-label={t("Steps")}>
                {[t("Your phone"), t("New passcode"), t("Confirm it")].map((label, i) => (
                  <li key={label} className="flex min-w-0 flex-1 flex-col gap-1.5" aria-current={i === stepNo ? "step" : undefined}>
                    <span className={cx("h-1.5 rounded-full", i <= stepNo ? "bg-brand-600" : "bg-line")} />
                    <span className={cx("truncate text-[12px] font-semibold", i === stepNo ? "text-brand-800" : "text-ink-muted")}>{label}</span>
                  </li>
                ))}
              </ol>
              <h2 className="text-xl font-bold tracking-tight">
                {step === "code" ? (reset ? t("Reset your passcode") : t("Confirm it's your phone"))
                  : step === "create" ? (reset ? t("Choose a new 5-digit passcode") : t("Choose a 5-digit passcode"))
                  : t("Enter it again to confirm")}
              </h2>
              <p className="mt-1 text-[14px] text-ink-muted">
                {step === "code" ? t("We sent a 6-digit code by SMS to the number ending {n}. It expires in 10 minutes.", { n: info?.masked })
                  : step === "create" ? t("You'll use it every time you sign in. Numbers only: avoid 12345, 11111 or the end of your phone number.")
                  : t("Type the same 5 numbers once more.")}
              </p>
            </div>

            <PasscodeInput
              key={step}
              id={`m-${step}`}
              length={step === "code" ? 6 : PASSCODE_LENGTH}
              masked={step !== "code"}
              autoComplete={step === "code" ? "one-time-code" : "new-password"}
              label={step === "code" ? t("6-digit code") : t("5-digit passcode")}
              describedBy="m-setup-help"
              value={value}
              onChange={(v) => { setValue(v); if (error) setError(null); }}
              onComplete={step === "code" ? checkCode : step === "create" ? chosen : confirmed}
              disabled={busy || entering}
              shake={shake}
              invalid={Boolean(error)}
            />
            <p id="m-setup-help" className={cx("min-h-5 text-[14px]", error ? "font-semibold text-danger" : "text-ink-muted")} aria-live="assertive">
              {busy || entering
                ? <span className="inline-flex items-center gap-2 text-ink-muted"><Loader2 aria-hidden className="size-4 animate-spin" /> {entering ? t("Saved. Signing you in…") : t("Checking…")}</span>
                : error ? t(error) : step === "code" ? t("It goes through as soon as the last number is typed.") : null}
            </p>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4">
              {back}
              {step === "code" && (
                <button type="button" className="btn btn-ghost btn-sm text-brand-800" disabled={busy || wait > 0} onClick={forgot}>
                  <MessageSquareText aria-hidden className="size-4" /> {wait > 0 ? t("Send code again in {n}s", { n: wait }) : t("Send a new code")}
                </button>
              )}
              {step === "confirm" && (
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => { setFirst(""); go("create"); }}>
                  {t("Start the passcode again")}
                </button>
              )}
            </div>
          </div>
        )}

        {step !== "phone" && (
          <p className="mt-5 flex items-start gap-2 text-[12px] text-ink-muted">
            <ShieldCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-brand-600" />
            {t("Never share your passcode or text codes. ADC coordinators will never ask for them.")}
          </p>
        )}
      </Card>

      {demo && (
        <Card className="p-5">
          <p className="font-semibold">{t("Demo accounts")}</p>
          <p className="mt-1 text-[14px] text-ink-muted">{t("Development only. The first sign-in texts a code; in development it is printed in the server terminal.")}</p>
          <ul className="mt-3 divide-y divide-line text-[14px]">
            {demo.map(([role, number, name]) => (
              <li key={number}>
                <button type="button" className="flex w-full flex-wrap items-center justify-between gap-2 py-2 text-left hover:text-brand-800" onClick={() => { setPhone(number); setInfo(null); go("phone"); }}>
                  <span><span className="font-semibold">{role}</span> · {name}</span>
                  <span className="font-mono text-ink-muted">{number}</span>
                </button>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
