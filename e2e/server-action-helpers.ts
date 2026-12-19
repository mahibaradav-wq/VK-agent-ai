import { expect, type APIRequestContext, type Page } from "@playwright/test";

const ACTION_HEADER = "next-action";

export async function captureServerActionRequest(page: Page, trigger: () => Promise<void>) {
  const requestPromise = page.waitForRequest(
    (req) => req.method() === "POST" && Boolean(req.headers()[ACTION_HEADER]),
    { timeout: 20_000 },
  );
  await trigger();
  const request = await requestPromise;
  const headers = request.headers();
  const postData = request.postData() ?? "";
  return {
    url: request.url(),
    actionId: headers[ACTION_HEADER] as string,
    postData,
    replayHeaders: Object.fromEntries(
      Object.entries(headers).filter(([name]) => {
        if (name === "content-length" || name === "host" || name === "connection" || name === "cookie") {
          return false;
        }
        return (
          name.startsWith("next-") ||
          name === "accept" ||
          name === "content-type" ||
          name === "origin" ||
          name === "referer"
        );
      }),
    ),
  };
}

export function multipartBoundary(headers: Record<string, string>) {
  const contentType = headers["content-type"] ?? "";
  const match = contentType.match(/boundary=([^;]+)/);
  return match?.[1]?.trim().replace(/^"|"$/g, "") ?? "";
}

export function remixServerActionBody(
  template: string,
  headers: Record<string, string>,
  fields: Record<string, string>,
  literalReplace?: Record<string, string>,
) {
  let body = template;
  for (const [from, to] of Object.entries(literalReplace ?? {})) {
    if (from) {
      body = body.split(from).join(to);
    }
  }
  const boundary = multipartBoundary(headers);
  if (!boundary) {
    return body;
  }
  for (const [name, value] of Object.entries(fields)) {
    body = replaceMultipartField(body, boundary, name, value);
  }
  return body;
}

export function replaceMultipartField(postData: string, boundary: string, name: string, value: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const fieldRe = new RegExp(
    `--${boundary}\\r\\nContent-Disposition: form-data; name="${escaped}"\\r\\n\\r\\n[^\\r]*`,
  );
  if (fieldRe.test(postData)) {
    return postData.replace(fieldRe, `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}`);
  }
  return `${postData}\r\n--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n--${boundary}--\r\n`;
}

export async function postServerAction(
  request: APIRequestContext,
  options: {
    url: string;
    cookieHeader: string;
    postData: string;
    extraHeaders?: Record<string, string>;
  },
) {
  return request.post(options.url, {
    headers: {
      cookie: options.cookieHeader,
      ...options.extraHeaders,
    },
    data: options.postData,
  });
}

export function cookieHeaderFrom(page: Page) {
  return page
    .context()
    .cookies()
    .then((cookies) => cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "));
}

export async function expectActionBodyRejects(response: Awaited<ReturnType<APIRequestContext["post"]>>, pattern: RegExp) {
  const body = await response.text();
  expect(response.status() === 200 || response.status() === 500).toBe(true);
  expect(body).toMatch(pattern);
}