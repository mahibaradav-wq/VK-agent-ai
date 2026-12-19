export const FIRST_SOCIAL_PLATFORM = "telegram" as const;

export const socialPlatformCatalog = [
  {
    id: "telegram",
    label: "Telegram",
    first: true,
    officialAuth: "Токен бота от @BotFather (Bot API)",
    passwordAllowed: false,
    docsUrl: "https://core.telegram.org/bots/api",
  },
  {
    id: "vk",
    label: "ВКонтакте",
    first: false,
    officialAuth:
      "Ключ админа клуба с photos.getWallUploadServer — текст и фото. Ключ сообщества с правом «Стена» — только текст, картинку выкладываете вручную. Сервисный ключ приложения только читает стены. Пароль не принимается.",
    passwordAllowed: false,
    docsUrl: "https://dev.vk.com/en/api/access-token/getting-started",
  },
  {
    id: "zen",
    label: "Яндекс Дзен",
    first: false,
    officialAuth: "В кабинете POLKA — только подготовка и экспорт. Официальный API Дзена для сторонних редакторов ограничен.",
    passwordAllowed: false,
    docsUrl: "https://yandex.ru/dev/zen/",
  },
  {
    id: "tiktok",
    label: "TikTok",
    first: false,
    officialAuth: "Content Posting API и Direct Post — после регистрации приложения и scope video.publish.",
    passwordAllowed: false,
    docsUrl: "https://developers.tiktok.com/doc/content-posting-api-get-started",
  },
  {
    id: "instagram",
    label: "Instagram",
    first: false,
    officialAuth: "Instagram Graph API через Meta — профессиональный аккаунт, OAuth, instagram_content_publish.",
    passwordAllowed: false,
    docsUrl: "https://developers.facebook.com/docs/instagram-platform",
  },
] as const;
