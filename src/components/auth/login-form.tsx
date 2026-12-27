"use client";

import { useActionState } from "react";

import { Button } from "@/components/ui/button";
import { StatusBanner } from "@/components/ui/status-banner";
import { loginUser, type AuthFormState } from "@/modules/auth/actions";

const initialState: AuthFormState = {
  status: "idle",
  message: "",
};

export function LoginForm({ email = "" }: { email?: string }) {
  const [state, formAction, pending] = useActionState(loginUser, initialState);
  const totpRequired = Boolean(state.totpRequired);

  return (
    <form action={formAction} className="grid gap-4">
      <label className="grid gap-2 text-sm font-medium text-ink">
        Email
        <input
          name="email"
          type="email"
          autoComplete="email"
          required
          defaultValue={state.email || email}
          className="min-h-11 rounded-2xl border border-ink/10 bg-white px-4 py-3 text-base font-normal text-ink"
        />
      </label>
      <label className="grid gap-2 text-sm font-medium text-ink">
        Пароль
        <input
          name="password"
          type="password"
          autoComplete="current-password"
          required
          className="min-h-11 rounded-2xl border border-ink/10 bg-white px-4 py-3 text-base font-normal text-ink"
        />
      </label>
      {totpRequired ? (
        <label className="grid gap-2 text-sm font-medium text-ink">
          Код TOTP или резервный код
          <input
            name="totp"
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            required
            className="min-h-11 rounded-2xl border border-ink/10 bg-white px-4 py-3 text-base font-normal text-ink"
          />
        </label>
      ) : null}
      {state.message ? (
        <StatusBanner tone={state.status === "success" ? "success" : "warning"}>
          <p>{state.message}</p>
        </StatusBanner>
      ) : null}
      <Button type="submit" disabled={pending}>
        {totpRequired ? "Подтвердить вход" : "Войти"}
      </Button>
    </form>
  );
}
