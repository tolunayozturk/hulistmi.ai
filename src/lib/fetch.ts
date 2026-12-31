import { hulistmiUserAgent } from "./origin";
import { UPSTREAM_CONTRACT } from "./upstream-contract";

export class NotFoundError extends Error {}
export class UpstreamPolicyError extends Error {}
export class UpstreamSizeError extends Error {}
export class UpstreamTimeoutError extends Error {}
export class ValidationError extends Error {}

// The code Huawei returns, with HTTP 200, for a document that does not exist.
const HUAWEI_DOCUMENT_NOT_FOUND = "92531031";
export const UPSTREAM_TIMEOUT_MS = 10_000;
export const MAX_UPSTREAM_RESPONSE_BYTES = 1_048_576;
const READ_BUFFER_BYTES = 131_072;
export const MAX_RENDERED_MARKDOWN_BYTES = 524_288;
export const MAX_MCP_REQUEST_BYTES = 131_072;

export interface VerifiedHuaweiRequest {
  url: string;
  headers?: Record<string, string>;
  body: unknown;
}

function assertAllowedHuaweiUrl(input: string): URL {
  const url = new URL(input);
  if (
    url.protocol !== "https:" ||
    !UPSTREAM_CONTRACT.allowedHosts.includes(url.hostname) ||
    !UPSTREAM_CONTRACT.allowedPaths.includes(url.pathname)
  ) {
    throw new Error(`Unverified Huawei upstream URL: ${input}`);
  }
  return url;
}

function collectVerifiedRequests(): VerifiedHuaweiRequest[] {
  return [
    ...Object.values(UPSTREAM_CONTRACT.catalogs).map((entry) => entry.request),
    ...Object.values(UPSTREAM_CONTRACT.documents).flatMap((doc) =>
      [
        doc.checkCenterGrayUser,
        doc.getDocumentById,
        "getCenterDocument" in doc ? doc.getCenterDocument : undefined,
      ].filter((request): request is VerifiedHuaweiRequest => Boolean(request)),
    ),
    {
      url: UPSTREAM_CONTRACT.search.url,
      headers: UPSTREAM_CONTRACT.search.headers,
      body: UPSTREAM_CONTRACT.search.searchBodyTemplate,
    },
  ];
}

function isVerifiedHeaderValue(name: string, value: string): boolean {
  return collectVerifiedRequests().some((request) =>
    Object.entries(request.headers ?? {}).some(
      ([key, verified]) => key.toLowerCase() === name && verified === value,
    ),
  );
}

function verifiedHeaders(
  request: VerifiedHuaweiRequest,
  origin: string | undefined,
): HeadersInit {
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": hulistmiUserAgent(origin),
  });
  for (const [key, value] of Object.entries(request.headers ?? {})) {
    const lower = key.toLowerCase();
    if (
      (lower === "origin" || lower === "referer") &&
      isVerifiedHeaderValue(lower, value)
    )
      headers.set(key, value);
  }
  return headers;
}

// `min` is in the Streams standard, but not in the Workers types yet.
interface MinimumReader {
  read(
    view: Uint8Array<ArrayBuffer>,
    options: { min: number },
  ): Promise<{ done: boolean; value?: Uint8Array<ArrayBuffer> }>;
}

async function readCappedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const contentLength = Number(response.headers.get("Content-Length") ?? "0");
  if (contentLength > maxBytes)
    throw new UpstreamSizeError(
      "Huawei upstream response exceeded maximum size",
    );
  if (!response.body) return response.text();

  // Every read costs CPU, and a default reader returns whatever has arrived, often a
  // few kilobytes. `min` waits for a full buffer; a runtime without it only reads
  // more often.
  const reader = response.body.getReader({ mode: "byob" });
  const decoder = new TextDecoder();
  let buffer = new ArrayBuffer(READ_BUFFER_BYTES);
  let text = "";
  let total = 0;
  while (true) {
    const { done, value } = await (reader as MinimumReader).read(
      new Uint8Array(buffer),
      { min: READ_BUFFER_BYTES },
    );
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new UpstreamSizeError(
          "Huawei upstream response exceeded maximum size",
        );
      }
      text += decoder.decode(value, { stream: true });
      buffer = value.buffer;
    }
    if (done) return text + decoder.decode();
  }
}

export async function fetchHuaweiJson<T>(
  request: VerifiedHuaweiRequest,
  origin: string | undefined,
  maxBytes = MAX_UPSTREAM_RESPONSE_BYTES,
): Promise<T> {
  const verifiedUrl = assertAllowedHuaweiUrl(request.url);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(verifiedUrl, {
      method: "POST",
      headers: verifiedHeaders(request, origin),
      body: JSON.stringify(request.body),
      // The allowlist checks only this URL, so a redirect must not take the
      // request to another one. A 3xx comes back as is and fails the ok check
      // below. Workers do not support "error".
      redirect: "manual",
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError")
      throw new UpstreamTimeoutError("Huawei upstream request timed out");
    throw error;
  } finally {
    clearTimeout(timeout);
  }

  const robots = response.headers.get("X-Robots-Tag")?.toLowerCase() ?? "";
  if (
    robots.includes("noai") ||
    robots.includes("none") ||
    robots.includes("noindex")
  ) {
    throw new UpstreamPolicyError(
      "Upstream policy disallows rendering this content",
    );
  }

  if (!response.ok)
    throw new Error(`Huawei upstream request failed: ${response.status}`);
  const data = JSON.parse(await readCappedText(response, maxBytes)) as T & {
    code?: number | string;
  };
  if (String(data.code) === HUAWEI_DOCUMENT_NOT_FOUND)
    throw new NotFoundError("Huawei document not found");
  return data;
}

export function assertRenderedMarkdownWithinLimit(content: string): string {
  // A UTF-16 code unit takes at most three bytes in UTF-8, so most pages need no count.
  if (
    content.length * 3 > MAX_RENDERED_MARKDOWN_BYTES &&
    new TextEncoder().encode(content).byteLength > MAX_RENDERED_MARKDOWN_BYTES
  ) {
    throw new UpstreamSizeError("Rendered markdown exceeded maximum size");
  }
  return content;
}
