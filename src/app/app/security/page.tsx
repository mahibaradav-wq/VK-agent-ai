import { auth } from "@/auth";
import { TotpSetupForm } from "@/components/app/totp-setup-form";
import { PageHeader } from "@/components/marketing/page-header";
import { Container } from "@/components/ui/container";
import { createPageMetadata } from "@/lib/metadata";
import { createTotpService } from "@/modules/auth/totp-service";
import { prisma } from "@/server/db/prisma";

export const metadata = createPageMetadata({
  title: "Безопасность",
  description: "Пароль остаётся обязательным. TOTP добавляет второй фактор и не ослабляет вход.",
  path: "/app/security",
});

export default async function SecurityPage() {
  const session = await auth();
  if (!session?.user?.id) {
    return null;
  }
  const status = await createTotpService(prisma).status(session.user.id);

  return (
    <>
      <PageHeader
        eyebrow="Кабинет"
        title="Безопасность входа"
        description="Пароль проверяется как раньше. TOTP можно включить дополнительно: без верного кода сессия не создаётся."
      />
      <Container className="max-w-xl pb-20">
        <p className="mb-6 text-sm text-ink/70">
          Сейчас 2FA {status.enabled ? "включена" : "выключена"}. Резервные коды показываются один раз после включения.
        </p>
        <TotpSetupForm enabled={status.enabled} />
      </Container>
    </>
  );
}
