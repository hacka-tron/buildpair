import { useState } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, View } from "react-native";
import { Wordmark } from "../components/kit";
import { useWide } from "../components/shell";
import { Text } from "../components/text";
import { Button, ErrorText, Field, LegalLinks, Screen } from "../components/ui";
import { authClient } from "../lib/auth";
import { useDropOpenedInvite } from "../lib/invite";
import { space, useColors } from "../lib/theme";

type Step = "sign-in" | "sign-up" | "confirm" | "forgot" | "reset";

const MIN_PASSWORD = 8;
const UNREACHABLE = "We couldn't reach Buildpair. Check your connection, or try again in a minute.";

/** Plain words for the errors people can hit here. */
function plain(error: { code?: string; message?: string } | null, fallback: string): string {
  const known: Record<string, string> = {
    INVALID_EMAIL_OR_PASSWORD: "That email and password don't match. Check them, or reset your password.",
    INVALID_EMAIL: "That email doesn't look right. Check it and try again.",
    INVALID_OTP: "That code isn't right. Check the email, or ask for a new code.",
    OTP_EXPIRED: "That code has expired. Ask for a new one.",
    TOO_MANY_ATTEMPTS: "Too many wrong codes. Ask for a new one.",
    PASSWORD_TOO_SHORT: `Use at least ${MIN_PASSWORD} characters for your password.`,
  };
  return (error?.code && known[error.code]) || error?.message || fallback;
}

export default function SignIn() {
  const colors = useColors();
  const wide = useWide();
  useDropOpenedInvite();
  const [step, setStep] = useState<Step>("sign-in");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  // Whether the code step opened because a code was just asked for, or for one the person already has.
  const [justSent, setJustSent] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  const go = (next: Step, message = "") => {
    setStep(next);
    setCode("");
    setError("");
    setNote(message);
    setJustSent(true);
  };
  /** Opens the step for a code asked for earlier on this device, saying why no new one was sent. */
  const enterEarlier = (next: "confirm" | "reset", why = "") => {
    go(next);
    setError(why);
    setJustSent(false);
  };
  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await work();
    } catch {
      // Also a busy server on the web: Cloudflare's own error page has no CORS headers, so the browser hides it.
      setError(UNREACHABLE);
    }
    setBusy(false);
  };
  const address = email.trim();

  const signIn = () =>
    run(async () => {
      const { error } = await authClient.signIn.email({ email: address, password });
      if (error?.code === "EMAIL_NOT_VERIFIED") {
        const sent = await authClient.emailOtp
          .sendVerificationOtp({ email: address, type: "email-verification" })
          .catch(() => ({ error: { message: UNREACHABLE } }));
        // A code from earlier still works, so the step to enter it opens either way.
        if (sent.error)
          return enterEarlier("confirm", plain(sent.error, "Couldn't send a code. Try again in a moment."));
        return go("confirm", "Confirm your email first. We sent you a new code.");
      }
      if (error) setError(plain(error, "Couldn't sign you in. Try again in a moment."));
    });

  const signUp = () =>
    run(async () => {
      if (!name.trim()) return setError("Add your name so your people know it's you.");
      if (password.length < MIN_PASSWORD)
        return setError(`Use at least ${MIN_PASSWORD} characters for your password.`);
      const { error } = await authClient.signUp.email({ name: name.trim(), email: address, password });
      if (error?.code === "TOO_MANY_CONFIRM_CODES")
        return enterEarlier("confirm", plain(error, "Couldn't send a code. Try again in a moment."));
      if (error) return setError(plain(error, "Couldn't make your account. Try again in a moment."));
      go("confirm");
    });

  const confirm = () =>
    run(async () => {
      // The password goes along so the person who proves the inbox is the one whose password counts.
      // Better Auth's types don't know the server takes it (see verify-email in apps/edge/src/app.ts).
      const body: { email: string; otp: string } = { email: address, otp: code.trim(), ...{ password } };
      const { error } = await authClient.emailOtp.verifyEmail(body);
      if (error) setError(plain(error, "That code didn't work. Check it or ask for a new one."));
    });

  const resendConfirm = () =>
    run(async () => {
      const { error } = await authClient.emailOtp.sendVerificationOtp({
        email: address,
        type: "email-verification",
      });
      if (error) setError(plain(error, "Couldn't send a code. Try again in a moment."));
      else {
        setNote("We sent a new code.");
        setJustSent(true);
      }
    });

  const forgot = () =>
    run(async () => {
      const { error } = await authClient.emailOtp.requestPasswordReset({ email: address });
      if (error) return setError(plain(error, "Couldn't send a code. Try again in a moment."));
      setPassword("");
      go("reset");
    });

  const haveResetCode = () => {
    if (!address.includes("@")) return setError("Enter your email first, so we know which code it is.");
    setPassword("");
    enterEarlier("reset");
  };

  const reset = () =>
    run(async () => {
      if (password.length < MIN_PASSWORD)
        return setError(`Use at least ${MIN_PASSWORD} characters for your password.`);
      const { error } = await authClient.emailOtp.resetPassword({
        email: address,
        otp: code.trim(),
        password,
      });
      if (error) return setError(plain(error, "That code didn't work. Check it or ask for a new one."));
      const signedIn = await authClient.signIn.email({ email: address, password });
      if (signedIn.error) go("sign-in", "Your password is set. Sign in with it.");
    });

  const emailField = (onSubmit: () => void) => (
    <Field
      label="Email"
      value={email}
      onChangeText={setEmail}
      autoCapitalize="none"
      autoComplete="email"
      keyboardType="email-address"
      inputMode="email"
      placeholder="you@example.com"
      onSubmitEditing={onSubmit}
    />
  );
  const passwordField = (onSubmit: () => void, fresh: boolean) => (
    <Field
      label="Password"
      value={password}
      onChangeText={setPassword}
      secureTextEntry
      accessibilityLabel="Password"
      autoCapitalize="none"
      autoComplete={fresh ? "new-password" : "current-password"}
      textContentType={fresh ? "newPassword" : "password"}
      placeholder={fresh ? `At least ${MIN_PASSWORD} characters` : undefined}
      onSubmitEditing={onSubmit}
    />
  );
  const codeField = (onSubmit: () => void) => (
    <Field
      label="Code"
      value={code}
      onChangeText={(t) => setCode(t.replace(/\D/g, ""))}
      keyboardType="number-pad"
      autoComplete="one-time-code"
      maxLength={6}
      placeholder="123456"
      onSubmitEditing={onSubmit}
    />
  );
  const sentTo = (lead: string) => (
    <Text style={{ fontSize: 15, color: colors.sub }}>
      {justSent ? lead : "If we emailed a 6-digit code to"}{" "}
      <Text style={{ fontWeight: "600", color: colors.ink }}>{address}</Text>
      {justSent
        ? ". It expires in 10 minutes."
        : " earlier, enter it here. A code works for 10 minutes, on the device that asked for it."}
    </Text>
  );
  const link = (label: string, onPress: () => void) => (
    <Button label={label} kind="secondary" onPress={onPress} />
  );
  const hasEmail = address.length > 0;

  return (
    <Screen>
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={{ flex: 1 }}>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            flexGrow: 1,
            justifyContent: wide ? "center" : "flex-start",
            padding: space.xl,
            // On a phone the page starts at the top like every other screen, so its steps do not jump.
            paddingTop: wide ? space.xl : 22,
            paddingBottom: wide ? space.xl : space.xxl,
          }}
        >
          <View style={{ gap: space.lg, maxWidth: 420, width: "100%", alignSelf: "center" }}>
            <Wordmark size={22} />
            <Text
              style={{
                fontSize: 40,
                fontWeight: "800",
                color: colors.ink,
                letterSpacing: -1.6,
                lineHeight: 42,
              }}
            >
              Set goals.{"\n"}Bring people along.
            </Text>
            <Text style={{ fontSize: 16, color: colors.sub, lineHeight: 23 }}>
              Track what you're building and the life around it, with a few people who check in when you go
              quiet.
            </Text>
            <View style={{ height: space.sm }} />
            {note ? <Text style={{ fontSize: 15, color: colors.ink }}>{note}</Text> : null}
            {step === "sign-in" ? (
              <>
                {emailField(signIn)}
                {passwordField(signIn, false)}
                <ErrorText>{error}</ErrorText>
                <Button label="Sign in" onPress={signIn} busy={busy} disabled={!hasEmail || !password} />
                {link("Forgot your password?", () => go("forgot"))}
                {link("New here? Make an account", () => go("sign-up"))}
              </>
            ) : null}
            {step === "sign-up" ? (
              <>
                <Field
                  label="Your name"
                  value={name}
                  onChangeText={setName}
                  autoComplete="name"
                  placeholder="Maya Chen"
                  maxLength={80}
                />
                {emailField(signUp)}
                {passwordField(signUp, true)}
                <ErrorText>{error}</ErrorText>
                <Button
                  label="Make my account"
                  onPress={signUp}
                  busy={busy}
                  disabled={!hasEmail || !password || !name.trim()}
                />
                <Text style={{ fontSize: 13, color: colors.faint, textAlign: "center" }}>
                  We email you a code once, to check the address is yours.
                </Text>
                {link("Have an account? Sign in", () => go("sign-in"))}
              </>
            ) : null}
            {step === "confirm" ? (
              <>
                {sentTo("We sent a 6-digit code to")}
                {codeField(confirm)}
                <ErrorText>{error}</ErrorText>
                <Button
                  label="Confirm and sign in"
                  onPress={confirm}
                  busy={busy}
                  disabled={code.length !== 6}
                />
                {link("Send a new code", resendConfirm)}
                <Text style={{ fontSize: 13, color: colors.faint, textAlign: "center" }}>
                  No code? If you already have an account, sign in or reset your password instead.
                </Text>
                {link("Back to sign in", () => go("sign-in"))}
              </>
            ) : null}
            {step === "forgot" ? (
              <>
                <Text style={{ fontSize: 15, color: colors.sub }}>
                  Enter your email and we'll send a code to set a new password.
                </Text>
                {emailField(forgot)}
                <ErrorText>{error}</ErrorText>
                <Button
                  label="Email me a code"
                  onPress={forgot}
                  busy={busy}
                  disabled={!address.includes("@")}
                />
                {link("Already have a code?", haveResetCode)}
                {link("Back to sign in", () => go("sign-in"))}
              </>
            ) : null}
            {step === "reset" ? (
              <>
                {sentTo("If there's an account for it, we sent a 6-digit code to")}
                {codeField(reset)}
                {passwordField(reset, true)}
                <ErrorText>{error}</ErrorText>
                <Button
                  label="Set password and sign in"
                  onPress={reset}
                  busy={busy}
                  disabled={code.length !== 6 || !password}
                />
                {link("Back to sign in", () => go("sign-in"))}
              </>
            ) : null}
            <Text style={{ fontSize: 13, color: colors.faint, textAlign: "center" }}>
              Got an invite link? Open it, then sign in, and we'll take it from there.
            </Text>
            <LegalLinks />
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </Screen>
  );
}
