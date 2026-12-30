// Account creation on the landing page: the email first, then name and password in the same place, then the emailed code that confirms the address. The session cookie is
// shared across buildpair.app subdomains, so after verifying we send people straight into the app.
(() => {
  const config = window.BUILDPAIR || {
    apiUrl: "http://localhost:8787",
    appUrl: "http://localhost:8081",
    googleEnabled: false,
    signupMode: "account",
  };
  const listMode = config.signupMode === "list";
  const form = document.getElementById("signup-form");
  if (!form) return;
  const steps = {
    details: form.querySelector('[data-step="details"]'),
    code: form.querySelector('[data-step="code"]'),
  };
  const errorEl = form.querySelector(".form-error");
  const nameEl = document.getElementById("name");
  const emailEl = document.getElementById("email");
  const passwordEl = document.getElementById("password");
  const codeEl = document.getElementById("code");
  const moreEl = form.querySelector("[data-more]");
  const doneEl = form.querySelector("[data-done]");
  let step = "details";
  let resendAt = 0;
  let busy = false;

  // Disabled in the HTML, so that without this script Enter can't send the form (and put the email in the address bar).
  steps.details.querySelector('button[type="submit"]').disabled = false;

  for (const a of document.querySelectorAll("[data-app-link]")) a.href = config.appUrl;
  if (listMode) {
    // Only the early access list is open: one email and one button, nothing else.
    const button = steps.details.querySelector('button[type="submit"]');
    button.dataset.label = "Join the list";
    button.textContent = "Join the list";
    document.getElementById("email").placeholder = "you@example.com";
  }
  if (config.googleEnabled && !listMode)
    for (const el of document.querySelectorAll("[data-google]")) el.hidden = false;
  for (const a of document.querySelectorAll("[data-focus-signup]")) {
    a.addEventListener("click", () =>
      setTimeout(() => (step === "details" ? emailEl : codeEl).focus({ preventScroll: true }), 350),
    );
  }

  const showError = (msg) => {
    errorEl.textContent = msg || "";
  };

  async function call(path, body) {
    let res;
    try {
      res = await fetch(`${config.apiUrl}${path}`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      throw new Error("We couldn't reach Buildpair. Check your connection and try again.");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // This one says how many hours to wait.
      if (data.code === "TOO_MANY_CONFIRM_CODES")
        throw Object.assign(new Error(data.message), { noMoreCodes: true });
      if (res.status === 429) throw new Error("Too many tries. Wait a minute, then try again.");
      const plain = {
        INVALID_OTP: "That code isn't right. Check the email, or ask for a new code.",
        OTP_EXPIRED: "That code has expired. Ask for a new one below.",
        TOO_MANY_ATTEMPTS: "Too many wrong codes. Ask for a new one below.",
        CONFIRM_NOT_REQUESTED: "Ask for a new code below. A code works only on the device that asked for it.",
        CONFIRMED_NOT_SIGNED_IN:
          "Your email is confirmed, but we couldn't sign you in just now. Sign in with your email and password. If that doesn't work, use Forgot your password.",
        NOT_OPEN: "Buildpair isn't open yet. Join the list on buildpair.app.",
        NOT_INVITED:
          "This is a test version of Buildpair, open to invited people only. Ask the person who invited you to add your email.",
        INVALID_EMAIL: "That email doesn't look right. Check it and try again.",
        PASSWORD_TOO_SHORT: "Use at least 8 characters for your password.",
      }[data.code];
      throw new Error(plain || "Something went wrong on our side. Try again in a moment.");
    }
    return data;
  }

  function setBusy(value) {
    busy = value;
    const button = steps[step].querySelector('button[type="submit"]');
    button.disabled = value;
    button.textContent = value ? "One moment…" : button.dataset.label;
  }

  function go(next) {
    step = next;
    steps.details.hidden = next !== "details";
    steps.code.hidden = next !== "code";
    showError("");
    (next === "code" ? codeEl : emailEl).focus();
  }

  /** What the code step says: a code was just sent, or enter one from earlier. */
  function describeCode(justSent) {
    form.querySelector("[data-sent]").hidden = !justSent;
    form.querySelector("[data-earlier]").hidden = justSent;
    for (const el of form.querySelectorAll("[data-email]")) el.textContent = emailEl.value.trim();
  }

  function codeSent() {
    resendAt = Date.now() + 30_000;
    describeCode(true);
  }

  async function joinList() {
    const email = emailEl.value.trim();
    if (!/^\S+@\S+\.\S+$/.test(email))
      return showError("That email doesn't look right. Check it and try again.");
    setBusy(true);
    try {
      await call("/early-access", { email });
    } catch (err) {
      setBusy(false);
      return showError(err.message);
    }
    setBusy(false);
    steps.details.hidden = true;
    doneEl.hidden = false;
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy) return;
    showError("");
    if (listMode) return joinList();
    try {
      if (step === "details" && moreEl.hidden) {
        // First tap of "Start free": check the email, then ask for the name and password in the same place.
        if (!/^\S+@\S+\.\S+$/.test(emailEl.value.trim()))
          return showError("That email doesn't look right. Check it and try again.");
        moreEl.hidden = false;
        form.querySelector("[data-have-account]").hidden = false;
        const button = steps.details.querySelector('button[type="submit"]');
        button.dataset.label = "Create account";
        button.textContent = "Create account";
        nameEl.focus();
      } else if (step === "details") {
        if (!nameEl.value.trim()) return showError("Add your name so your people know it's you.");
        if (!/^\S+@\S+\.\S+$/.test(emailEl.value.trim()))
          return showError("That email doesn't look right. Check it and try again.");
        if (passwordEl.value.length < 8) return showError("Use at least 8 characters for your password.");
        setBusy(true);
        // Making the account emails the code. If the email already has an account, nothing is sent.
        await call("/api/auth/sign-up/email", {
          name: nameEl.value.trim(),
          email: emailEl.value.trim(),
          password: passwordEl.value,
        });
        codeSent();
        setBusy(false);
        go("code");
      } else {
        const otp = codeEl.value.replace(/\D/g, "");
        if (otp.length !== 6) return showError("Enter the 6-digit code from the email.");
        setBusy(true);
        // Confirming the email also signs you in.
        await call("/api/auth/email-otp/verify-email", {
          email: emailEl.value.trim(),
          otp,
          password: passwordEl.value,
        });
        window.location.assign(config.appUrl);
      }
    } catch (err) {
      setBusy(false);
      // No new code can be sent today, but one from earlier still works, so the step to enter it opens.
      if (err.noMoreCodes && step === "details") {
        describeCode(false);
        go("code");
      }
      showError(err.message);
    }
  });

  document.getElementById("resend").addEventListener("click", async () => {
    const wait = Math.ceil((resendAt - Date.now()) / 1000);
    if (wait > 0) return showError(`You can ask for a new code in ${wait} seconds.`);
    try {
      await call("/api/auth/email-otp/send-verification-otp", {
        email: emailEl.value.trim(),
        type: "email-verification",
      });
      codeSent();
      showError("");
      codeEl.value = "";
      codeEl.focus();
    } catch (err) {
      showError(err.message);
    }
  });
  document.getElementById("back").addEventListener("click", () => go("details"));
  codeEl.addEventListener("input", () => {
    if (codeEl.value.replace(/\D/g, "").length === 6) form.requestSubmit();
  });

  document.getElementById("google")?.addEventListener("click", async () => {
    try {
      const data = await call("/api/auth/sign-in/social", { provider: "google", callbackURL: config.appUrl });
      if (data.url) window.location.assign(data.url);
    } catch (err) {
      showError(err.message);
    }
  });
})();
