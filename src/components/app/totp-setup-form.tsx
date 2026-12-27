"use client";

import { useActionState } from "react";

import { Button } from "@/components/ui/button";
import { StatusBanner } from "@/components/ui/status-banner";
import {
  beginTotpSetup,
  confirmTotpSetup,
  disableTotp,
  type AuthFormState,
} from "@/modules/auth/actions";

const initialState: AuthFormState = { status: "idle", message: "" };

export function TotpSetupForm({ enabled }: { enabled: boolean }) {
  const [beginState, beginAction, beginPending] = useActionState(beginTotpSetup, initialState);
  const [confirmState, confirmAction, confirmPending] = useActionState(confirmTotpSetup, initialState);
  const [disableState, disableAction, disablePending] = useActionState(disableTotp, initialState);

  if (enabled) {
    return (
      <form action={disableAction} className="grid gap-4">
        <label className="grid gap-2 text-sm font-medium text-ink">
          Пароль
          <input name="password" type="password" required className="min-h-11 rounded-2xl border border-ink/10 bg-white px-4 py-3" />
        </label>
        <label className="grid gap-2 text-sm font-medium text-ink">
          Код TOTP или резервный код
          <input name="totp" required className="min-h-11 rounded-2xl border border-ink/10 bg-white px-4 py-3" />
        </label>
        {disableState.message ? (
          <StatusBanner tone={disableState.status === "success" ? "success" : "warning"}>
            <p>{disableState.message}</p>
          </StatusBanner>
        ) : null}
        <Button type="submit" disabled={disablePending}>
          Выключить 2FA
        </Button>
      </form>
    );
  }

  return (
    <div className="grid gap-6">
      <form action={beginAction}>
        <Button type="submit" disabled={beginPending}>
          Создать секрет TOTP
        </Button>
      </form>
      {beginState.totpSecret ? (
        <div className="grid gap-2 text-sm text-ink/80">
          <p>
            Секрет: <code>{beginState.totpSecret}</code>
          </p>
          <p className="break-all">{beginState.otpauthUrl}</p>
        </div>
      ) : null}
      {beginState.message ? (
        <StatusBanner tone="success">
          <p>{beginState.message}</p>
        </StatusBanner>
      ) : null}
      <form action={confirmAction} className="grid gap-4">
        <label className="grid gap-2 text-sm font-medium text-ink">
          Код из приложения
          <input name="totp" required className="min-h-11 rounded-2xl border border-ink/10 bg-white px-4 py-3" />
        </label>
        {confirmState.message ? (
          <StatusBanner tone={confirmState.status === "success" ? "success" : "warning"}>
            <p>{confirmState.message}</p>
          </StatusBanner>
        ) : null}
        {confirmState.backupCodes?.length ? (
          <ul className="grid gap-1 text-sm">
            {confirmState.backupCodes.map((code) => (
              <li key={code}>
                <code>{code}</code>
              </li>
            ))}
          </ul>
        ) : null}
        <Button type="submit" disabled={confirmPending}>
          Подтвердить и включить 2FA
        </Button>
      </form>
    </div>
  );
}
