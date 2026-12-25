export class ApiClientError extends Error {
  status: number;
  code: string;
  traceId: string;
  details?: unknown;

  constructor(status: number, code: string, message: string, traceId = "", details?: unknown) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
    this.traceId = traceId;
    this.details = details;
  }
}

let csrfToken = "";

export function setCsrfToken(token: string): void {
  csrfToken = token;
}

function isJsonBody(body: unknown): boolean {
  return body !== undefined && body !== null && !(body instanceof FormData) && typeof body !== "string" && !(body instanceof Blob);
}

export async function api<T>(path: string, options: {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
} = {}): Promise<T> {
  const method = (options.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (isJsonBody(options.body)) headers["Content-Type"] = "application/json";
  if (!["GET", "HEAD", "OPTIONS"].includes(method) && csrfToken) headers["X-CSRF-Token"] = csrfToken;

  const response = await fetch(path, {
    method,
    credentials: "include",
    headers,
    body: options.body === undefined ? undefined : isJsonBody(options.body) ? JSON.stringify(options.body) : (options.body as BodyInit),
    signal: options.signal,
  });

  const contentType = response.headers.get("content-type") ?? "";
  if (!response.ok) {
    let code = `HTTP_${response.status}`;
    let message = `请求失败（${response.status}）`;
    let traceId = response.headers.get("x-trace-id") ?? "";
    let details: unknown;
    try {
      const data = await response.json() as Record<string, unknown>;
      if (typeof data.code === "string") code = data.code;
      if (typeof data.message === "string") message = data.message;
      if (typeof data.trace_id === "string") traceId = data.trace_id;
      details = data.details;
    } catch {
      // ignore non-JSON error body
    }
    if (response.status === 401) window.dispatchEvent(new CustomEvent("auth:unauthorized"));
    throw new ApiClientError(response.status, code, message, traceId, details);
  }

  if (response.status === 204) return undefined as T;
  if (contentType.includes("application/json")) return await response.json() as T;
  return await response.text() as unknown as T;
}

export function getErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError) return `${error.message}${error.traceId ? `（${error.traceId.slice(0, 18)}…）` : ""}`;
  if (error instanceof Error) return error.message;
  return "未知错误";
}
