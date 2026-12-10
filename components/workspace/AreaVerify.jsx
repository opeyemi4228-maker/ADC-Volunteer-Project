"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { BadgeCheck, ChevronDown, Loader2, MapPin, ShieldCheck, Sparkles, X } from "lucide-react";

import { cx, fmt, dateLabel } from "@/components/ui";
import { loadLgas } from "@/components/forms/api";
import { post } from "./actions";

const ENDPOINT = "/api/v1/volunteers/verify-area";
const KIND = { state: "state", lga: "LGA", ward: "ward" };

async function getJson(url) {
  const res = await fetch(url);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? "Something went wrong. Try again.");
  return json;
}

/**
 * "Verify a whole area": pick a state, LGA or ward inside your own area, then
 *  - verify everyone waiting there in one go, and/or
 *  - have every new registration there verified the moment it arrives.
 * Possible duplicates and people asked for more information are left for a
 * person to check, and the box says how many.
 *
 * `states`: the states the viewer can choose from; `fixed`: the levels their
 * position pins (a ward coordinator's ward, an LGA coordinator's LGA …).
 */
export default function AreaVerify({ states, fixed, initialAuto, defaultOpen = false }) {
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const [open, setOpen] = useState(defaultOpen);
  const [state, setState] = useState(fixed.state ?? (states.length === 1 ? states[0].code : ""));
  const [lga, setLga] = useState(fixed.lga ?? "");
  const [ward, setWard] = useState(fixed.ward ?? "");
  const [lgas, setLgas] = useState([]);
  const [preview, setPreview] = useState(null);
  const [loading, setLoading] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [progress, setProgress] = useState(null); // { done, running }
  const [error, setError] = useState("");
  const [auto, setAuto] = useState(initialAuto);
  const [switching, setSwitching] = useState(false);
  const ask = useRef(0);

  const area = ward || lga || state;

  useEffect(() => {
    if (!state) return setLgas([]);
    let live = true;
    loadLgas(state).then((l) => live && setLgas(l)).catch(() => live && setLgas([]));
    return () => { live = false; };
  }, [state]);

  async function refreshPreview(code = area) {
    const n = ++ask.current;
    if (!code) return setPreview(null);
    setLoading(true);
    setError("");
    try {
      const p = await getJson(`${ENDPOINT}?area=${encodeURIComponent(code)}`);
      if (n === ask.current) setPreview(p);
    } catch (e) {
      if (n === ask.current) { setPreview(null); setError(e.message); }
    } finally {
      if (n === ask.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    setConfirming(false);
    setProgress(null);
    refreshPreview(area);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [area, open]);

  const wards = lgas.find((l) => l.code === lga)?.wards ?? [];
  const stateName = states.find((s) => s.code === state)?.name ?? fixed.stateName ?? "";

  async function verifyAll() {
    setConfirming(false);
    setError("");
    let total = 0;
    setProgress({ done: 0, running: true });
    try {
      for (let round = 0; round < 500; round += 1) {
        const r = await post(ENDPOINT, { area, action: "verify" });
        total += r.verified;
        setProgress({ done: total, running: r.more });
        if (!r.more) break;
      }
    } catch (e) {
      setError(e.message);
    }
    setProgress((p) => ({ done: p?.done ?? total, running: false }));
    await refreshPreview(area);
    startRefresh(() => router.refresh());
  }

  async function switchAuto(code, on) {
    setSwitching(true);
    setError("");
    try {
      const r = await post(ENDPOINT, { area: code, action: "auto", on });
      setAuto(r.auto);
      if (code === area) await refreshPreview(area);
    } catch (e) {
      setError(e.message);
    } finally {
      setSwitching(false);
    }
  }

  const select = (id, label, value, onChange, options, all, disabled) => (
    <label htmlFor={id} className="flex min-w-0 flex-col gap-1">
      <span className="text-[13px] font-semibold text-ink-muted">{label}</span>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} className="input !min-h-11 !py-1.5 text-[15px] disabled:opacity-100 disabled:bg-surface-alt">
        {all !== null && <option value="">{all}</option>}
        {options.map((o) => <option key={o.code} value={o.code}>{o.name}</option>)}
      </select>
    </label>
  );

  const running = progress?.running;
  const isOn = Boolean(preview?.auto);

  return (
    <section className="card mb-4 overflow-hidden" aria-labelledby="area-verify-title">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls="area-verify-body"
        className="flex w-full items-center gap-3 px-4 py-3.5 text-left hover:bg-surface-alt/60 sm:px-5"
      >
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-brand-50 text-brand-700"><BadgeCheck aria-hidden className="size-5" /></span>
        <span className="min-w-0 flex-1">
          <span id="area-verify-title" className="block text-[16px] font-bold tracking-tight">Verify a whole area</span>
          <span className="block text-[13px] text-ink-muted">
            Verify everyone waiting in a state, LGA or ward at once, or verify new registrations there automatically.
          </span>
        </span>
        {auto.length > 0 && (
          <span className="hidden shrink-0 items-center gap-1 rounded-full bg-success-bg px-2.5 py-1 text-[12px] font-semibold text-success sm:inline-flex">
            <Sparkles aria-hidden className="size-3.5" /> Automatic in {auto.length} {auto.length === 1 ? "area" : "areas"}
          </span>
        )}
        <ChevronDown aria-hidden className={cx("size-5 shrink-0 text-ink-muted transition-transform", open && "rotate-180")} />
      </button>

      {open && (
        <div id="area-verify-body" className="border-t border-line px-4 pb-5 pt-4 sm:px-5">
          <div className="grid gap-3 sm:grid-cols-3">
            {select("av-state", "State", state, (v) => { setState(v); setLga(""); setWard(""); },
              fixed.state ? [{ code: fixed.state, name: stateName }] : states, fixed.state ? null : "Choose a state", Boolean(fixed.state) || running)}
            {select("av-lga", "LGA", lga, (v) => { setLga(v); setWard(""); },
              lgas, fixed.lga ? null : state ? `All of ${stateName}` : "Choose a state first", Boolean(fixed.lga) || !state || running)}
            {select("av-ward", "Ward", ward, setWard,
              wards, fixed.ward ? null : lga ? `All of ${lgas.find((l) => l.code === lga)?.name ?? "the LGA"}` : "Choose an LGA first", Boolean(fixed.ward) || !lga || running)}
          </div>

          {error && <p role="alert" className="mt-4 rounded-lg bg-danger-bg px-3 py-2 text-[14px] font-medium text-danger">{error}</p>}

          {!area && <p className="mt-4 text-[14px] text-ink-muted">Choose a state to start. Leave LGA and ward on “All” to cover the whole state.</p>}

          {area && (loading && !preview ? (
            <p className="mt-5 flex items-center gap-2 text-[14px] text-ink-muted"><Loader2 aria-hidden className="size-4 animate-spin" /> Counting volunteers…</p>
          ) : preview && (
            <div className={cx("mt-5 grid gap-4 lg:grid-cols-2", loading && "opacity-60")} aria-busy={loading}>
              {/* Verify everyone waiting now */}
              <div className="rounded-xl border border-line p-4">
                <p className="flex items-center gap-1.5 text-[13px] font-semibold text-ink-muted"><MapPin aria-hidden className="size-4" /> {preview.name} {KIND[preview.type]}</p>
                <p className="mt-2 text-[28px] font-extrabold leading-none tracking-tight">{fmt(preview.waiting)}</p>
                <p className="mt-1 text-[14px] text-ink-muted">{preview.waiting === 1 ? "volunteer waiting to be verified" : "volunteers waiting to be verified"}</p>
                {(preview.flagged > 0 || preview.info > 0) && (
                  <p className="mt-2 text-[13px] text-ink-muted">
                    Left for you to check one by one:{" "}
                    {[preview.flagged > 0 && `${fmt(preview.flagged)} possible ${preview.flagged === 1 ? "duplicate" : "duplicates"}`,
                      preview.info > 0 && `${fmt(preview.info)} asked for more information`].filter(Boolean).join(" and ")}.
                  </p>
                )}

                {progress && (
                  <div className="mt-3" role="status" aria-live="polite">
                    {running ? (
                      <p className="flex items-center gap-2 text-[14px] font-semibold text-brand-800"><Loader2 aria-hidden className="size-4 animate-spin" /> Verifying… {fmt(progress.done)} done so far</p>
                    ) : (
                      <p className="flex items-center gap-2 text-[14px] font-semibold text-success"><ShieldCheck aria-hidden className="size-4" /> {fmt(progress.done)} {progress.done === 1 ? "volunteer" : "volunteers"} verified in {preview.name}.</p>
                    )}
                  </div>
                )}

                {!running && (confirming ? (
                  <div className="mt-4 rounded-lg bg-surface-alt p-3">
                    <p className="text-[14px] font-semibold">Verify all {fmt(preview.waiting)} in {preview.name}?</p>
                    <p className="mt-1 text-[13px] text-ink-muted">They'll show as verified straight away and can download their certificate. You can still reject anyone later from their record.</p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button type="button" className="btn btn-primary btn-sm" onClick={verifyAll}><ShieldCheck aria-hidden className="size-4" /> Yes, verify {fmt(preview.waiting)}</button>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirming(false)}>Cancel</button>
                    </div>
                  </div>
                ) : (
                  <button type="button" className="btn btn-primary mt-4 w-full sm:w-auto" disabled={!preview.waiting || refreshing} onClick={() => setConfirming(true)}>
                    <ShieldCheck aria-hidden className="size-5" />
                    {preview.waiting ? `Verify all ${fmt(preview.waiting)}` : "Nobody waiting here"}
                  </button>
                ))}
              </div>

              {/* Automatic from now on */}
              <div className={cx("rounded-xl border p-4", isOn ? "border-success/40 bg-success-bg/50" : "border-line")}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p id="av-auto-label" className="text-[15px] font-bold">Verify new registrations automatically</p>
                    <p className="mt-1 text-[13px] text-ink-muted">
                      Everyone who registers to vote in {preview.name} is verified the moment they finish. Possible duplicates still wait for you.
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={isOn}
                    aria-labelledby="av-auto-label"
                    disabled={switching}
                    onClick={() => switchAuto(preview.code, !isOn)}
                    className={cx("relative mt-0.5 inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600",
                      isOn ? "bg-success" : "bg-ink-muted/40", switching && "opacity-60")}
                  >
                    <span className={cx("inline-block size-5 rounded-full bg-white shadow transition-transform", isOn ? "translate-x-6" : "translate-x-1")} />
                  </button>
                </div>
                <p className="mt-3 text-[13px] font-semibold" aria-live="polite">
                  {switching ? "Saving…" : isOn
                    ? <span className="text-success">On since {dateLabel(preview.auto.at)}{preview.auto.by ? `, by ${preview.auto.by}` : ""}</span>
                    : <span className="text-ink-muted">Off: a coordinator verifies each new volunteer.</span>}
                </p>
              </div>
            </div>
          ))}

          {auto.length > 0 && (
            <div className="mt-5 border-t border-line pt-4">
              <p className="text-[13px] font-semibold text-ink-muted">New registrations are verified automatically in:</p>
              <ul className="mt-2 flex flex-wrap gap-2">
                {auto.map((a) => (
                  <li key={a.code} className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-success/40 bg-success-bg/60 pl-3 pr-1 text-[13px]">
                    <Sparkles aria-hidden className="size-3.5 text-success" />
                    <span className="font-semibold">{a.name}</span> <span className="text-ink-muted">{KIND[a.type]}</span>
                    <button type="button" disabled={switching} onClick={() => switchAuto(a.code, false)} className="ml-0.5 grid size-7 place-items-center rounded-full text-ink-muted hover:bg-white hover:text-danger" aria-label={`Turn off automatic verification in ${a.name}`} title="Turn off">
                      <X aria-hidden className="size-4" />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
