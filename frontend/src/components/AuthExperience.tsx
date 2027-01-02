import { lazy, Suspense, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { login, register, requestAccountRecovery, resetAccountPassword } from "../api";

const AuthScene = lazy(() => import("./AuthScene"));
type Mode = "login" | "register" | "recover" | "reset";
const slugify = (value: string) => value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 180);

function feedback(kind: "success" | "error") {
  if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
    try { navigator.vibrate(kind === "success" ? 18 : [48, 35, 48]); } catch { /* vibration is optional */ }
  }
  if (kind === "success" && typeof window !== "undefined") {
    try {
      const AudioContextCtor = window.AudioContext;
      if (!AudioContextCtor) return;
      const audio = new AudioContextCtor();
      const now = audio.currentTime;
      const notes = [880, 1174.66];
      notes.forEach((frequency, index) => {
        const oscillator = audio.createOscillator();
        const gain = audio.createGain();
        oscillator.type = "sine";
        oscillator.frequency.value = frequency;
        gain.gain.setValueAtTime(0.0001, now + index * 0.075);
        gain.gain.exponentialRampToValueAtTime(0.075, now + index * 0.075 + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + index * 0.075 + 0.105);
        oscillator.connect(gain); gain.connect(audio.destination);
        oscillator.start(now + index * 0.075); oscillator.stop(now + index * 0.075 + 0.11);
      });
      window.setTimeout(() => void audio.close().catch(() => undefined), 450);
    } catch { /* audio is progressive enhancement */ }
  }
}

function EyeIcon({ visible }: { visible: boolean }) {
  return visible
    ? <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.2 12s3.4-6.2 9.8-6.2S21.8 12 21.8 12s-3.4 6.2-9.8 6.2S2.2 12 2.2 12Z"/><circle cx="12" cy="12" r="2.8"/><path d="m4 4 16 16"/></svg>
    : <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.2 12s3.4-6.2 9.8-6.2S21.8 12 21.8 12s-3.4 6.2-9.8 6.2S2.2 12 2.2 12Z"/><circle cx="12" cy="12" r="2.8"/></svg>;
}

export default function AuthExperience({ done }: { done: () => void }) {
  const resetToken = useMemo(() => new URLSearchParams(window.location.search).get("reset") ?? "", []);
  const [mode, setMode] = useState<Mode>(resetToken ? "reset" : "login");
  const [name, setName] = useState("");
  const [businessSlug, setBusinessSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const validLength = password.length >= 12;
  const progress = Math.min(100, password.length / 12 * 100);

  function switchMode(next: Mode) {
    setMode(next); setError(""); setNotice(""); setPassword(""); setConfirmPassword("");
    if (next !== "reset" && new URLSearchParams(window.location.search).has("reset")) {
      window.history.replaceState({}, "", window.location.pathname);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setBusy(true); setError(""); setNotice("");
    try {
      if (mode === "login") {
        await login({ email, business_slug: businessSlug, password });
        feedback("success"); done(); return;
      }
      if (mode === "register") {
        if (!validLength) throw new Error("Use at least 12 characters for your password.");
        await register({ business_name: name, business_slug: businessSlug, email, password });
        feedback("success"); done(); return;
      }
      if (mode === "recover") {
        await requestAccountRecovery(email);
        setNotice("If an ISKORA account matches that email, we’ve sent a secure recovery message with your workspace address and next steps.");
        feedback("success"); return;
      }
      if (!resetToken) throw new Error("This recovery link is incomplete. Request a new one.");
      if (!validLength) throw new Error("Use at least 12 characters for your new password.");
      if (password !== confirmPassword) throw new Error("The passwords do not match.");
      await resetAccountPassword(resetToken, password);
      feedback("success");
      window.history.replaceState({}, "", window.location.pathname);
      setPassword(""); setConfirmPassword(""); setMode("login");
      setNotice("Your password has been changed. Sign in with your new password.");
    } catch (cause) {
      feedback("error");
      setError(cause instanceof Error ? cause.message : "We couldn’t complete that request. Please try again.");
    } finally { setBusy(false); }
  }

  const title = mode === "login" ? "Welcome back." : mode === "register" ? "Build your workspace." : mode === "recover" ? "Let’s get you back in." : "Choose a new password.";
  const description = mode === "login" ? "Your business, clear and in control." : mode === "register" ? "A calmer way to run the moving parts of your business." : mode === "recover" ? "We’ll help you find your workspace and securely reset your password." : "Create a new password to secure your ISKORA account.";

  return <main className="auth auth-v2">
    <section className="auth-v2-visual">
      <div className="auth-v2-scene" aria-hidden="true"><Suspense fallback={null}><AuthScene /></Suspense></div>
      <div className="auth-v2-orbit auth-v2-orbit-one" aria-hidden="true"/><div className="auth-v2-orbit auth-v2-orbit-two" aria-hidden="true"/>
      <a className="auth-v2-brand" href="/" aria-label="ISKORA home"><span className="auth-v2-mark">I</span><span>ISKORA</span></a>
      <div className="auth-v2-story">
        <span className="auth-v2-eyebrow"><i/> BUSINESS OPERATIONS, IN MOTION</span>
        <h1>Make room<br/>for <em>what’s next.</em></h1>
        <p>Stock, customers, orders and cash flow — connected in one confident workspace.</p>
      </div>
      <div className="auth-v2-foot"><span>01 / ONE CLEAR WORKSPACE</span><span>BUILT FOR THE WAY BUSINESS MOVES</span></div>
      <div className="auth-v2-glow" aria-hidden="true"/>
    </section>
    <section className="auth-v2-panel">
      <div className="auth-v2-panel-top"><span className="auth-v2-mobile-brand"><span className="auth-v2-mark">I</span> ISKORA</span><span className="auth-v2-secure"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 8V6a5 5 0 0 1 10 0v2M4 8h12v9H4z"/></svg> SECURE ACCESS</span></div>
      <form className="auth-v2-form" onSubmit={submit}>
        <div className="auth-v2-heading"><span className="auth-v2-eyebrow">{mode === "login" ? "YOUR WORKSPACE" : mode === "register" ? "GET STARTED" : mode === "recover" ? "ACCOUNT RECOVERY" : "SECURITY UPDATE"}</span><h2>{title}</h2><p>{description}</p></div>
        {mode === "register" && <label className="auth-v2-field"><span>Business name</span><input required minLength={2} maxLength={160} autoComplete="organization" value={name} onChange={e => { setName(e.target.value); if (!slugEdited) setBusinessSlug(slugify(e.target.value)); }} placeholder="e.g. Acme Stores"/></label>}
        {(mode === "login" || mode === "register") && <label className="auth-v2-field"><span>Workspace address</span><input required minLength={3} maxLength={180} pattern="[a-z0-9]+(?:-[a-z0-9]+)*" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={businessSlug} onChange={e => { setBusinessSlug(e.target.value.toLowerCase()); setSlugEdited(true); }} placeholder="your-business"/><small>{mode === "register" ? "Your unique workspace address." : "The address chosen when your workspace was created."}</small></label>}
        {mode !== "reset" && <label className="auth-v2-field"><span>Email address</span><input required type="email" maxLength={255} autoComplete="email" autoCapitalize="none" autoCorrect="off" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@business.com"/></label>}
        {(mode === "login" || mode === "register" || mode === "reset") && <>
          <label className="auth-v2-field"><span>{mode === "reset" ? "New password" : "Password"}</span><span className="auth-v2-password-wrap"><input required type={showPassword ? "text" : "password"} minLength={mode === "login" ? 1 : 12} maxLength={128} autoComplete={mode === "login" ? "current-password" : "new-password"} value={password} onChange={e => setPassword(e.target.value)} placeholder={mode === "login" ? "Enter your password" : "At least 12 characters"}/><button className="auth-v2-eye" type="button" onClick={() => setShowPassword(v => !v)} aria-label={showPassword ? "Hide password" : "Show password"} aria-pressed={showPassword}><EyeIcon visible={showPassword}/></button></span>
            <span className="auth-v2-password-meter" role="progressbar" aria-label="Password length" aria-valuemin={0} aria-valuemax={12} aria-valuenow={Math.min(12, password.length)}><i style={{width: progress + "%"}} className={validLength ? "is-valid" : ""}/></span>
            <small className="auth-v2-meter-copy"><span>{validLength ? "Password length requirement met" : "12 characters required"}</span><b className={validLength ? "is-valid" : ""}>{Math.min(password.length, 12)} / 12</b></small>
          </label>
        </>}
        {mode === "reset" && <label className="auth-v2-field"><span>Confirm new password</span><span className="auth-v2-password-wrap"><input required type={showConfirm ? "text" : "password"} minLength={12} maxLength={128} autoComplete="new-password" value={confirmPassword} onChange={e => setConfirmPassword(e.target.value)} placeholder="Enter the password again"/><button className="auth-v2-eye" type="button" onClick={() => setShowConfirm(v => !v)} aria-label={showConfirm ? "Hide confirmation" : "Show confirmation"} aria-pressed={showConfirm}><EyeIcon visible={showConfirm}/></button></span></label>}
        {error && <div className="auth-v2-message is-error" role="alert">{error}</div>}
        {notice && <div className="auth-v2-message is-success" role="status">{notice}</div>}
        <button className="auth-v2-submit" type="submit" disabled={busy}>{busy ? <><i className="auth-v2-spinner"/> Working securely…</> : mode === "login" ? "Sign in to ISKORA" : mode === "register" ? "Create workspace" : mode === "recover" ? "Send recovery email" : "Update password"}<span aria-hidden="true">↗</span></button>
        {mode === "login" && <div className="auth-v2-links"><button type="button" onClick={() => switchMode("recover")}>Forgot password or workspace address?</button></div>}
        {mode === "recover" && <p className="auth-v2-back">Remembered it? <button type="button" onClick={() => switchMode("login")}>Back to sign in</button></p>}
        {mode === "reset" && <p className="auth-v2-back">Have your password? <button type="button" onClick={() => switchMode("login")}>Back to sign in</button></p>}
        {mode === "login" || mode === "register" ? <p className="auth-v2-switch">{mode === "login" ? "New to ISKORA?" : "Already have a workspace?"}<button type="button" onClick={() => switchMode(mode === "login" ? "register" : "login")}>{mode === "login" ? "Create an account" : "Sign in"}</button></p> : null}
      </form>
      <div className="auth-v2-footer"><span>PRIVATE BY DESIGN</span><span>© {new Date().getFullYear()} ISKORA</span></div>
    </section>
  </main>;
}
