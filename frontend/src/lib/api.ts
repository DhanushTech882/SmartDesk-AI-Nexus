export class ApiError extends Error {
  status: number;
  code: string;
  requestId?: string | null;
  details?: Array<{ field: string; message: string }>;

  constructor(
    message: string,
    status: number,
    code = "API_ERROR",
    requestId?: string | null,
    details?: Array<{ field: string; message: string }>
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
  }
}

export interface ApiFetchOptions extends RequestInit {
  timeoutMs?: number;
}

/**
 * Centralized API fetch helper:
 *  - Sends HTTP-only cookies via credentials: 'include'
 *  - Enforces request timeout via AbortController
 *  - Parses standardized backend error format { success: false, error: { code, message, details }, requestId }
 *  - Never silently swallows errors or fabricates success responses
 */
export async function apiFetch<T = any>(
  url: string,
  options: ApiFetchOptions = {}
): Promise<T> {
  const { timeoutMs = 60000, headers, ...rest } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      ...rest,
      credentials: "include",
      headers,
      signal: controller.signal,
    });

    const contentType = res.headers.get("content-type") || "";
    const isJson = contentType.includes("application/json");
    const payload = isJson ? await res.json().catch(() => null) : await res.text().catch(() => null);

    if (!res.ok) {
      if (payload && typeof payload === "object" && "error" in payload) {
        const errObj = (payload as any).error;
        const msg =
          typeof errObj === "string"
            ? errObj
            : errObj?.message || `Request failed (${res.status}).`;
        throw new ApiError(
          msg,
          res.status,
          typeof errObj === "object" ? errObj?.code || "API_ERROR" : "API_ERROR",
          (payload as any).requestId || res.headers.get("x-request-id"),
          typeof errObj === "object" ? errObj?.details : undefined
        );
      }
      throw new ApiError(
        typeof payload === "string" && payload.trim()
          ? payload
          : `Request failed with status ${res.status}.`,
        res.status,
        "HTTP_ERROR",
        res.headers.get("x-request-id")
      );
    }

    return payload as T;
  } catch (err: any) {
    if (err instanceof ApiError) throw err;
    if (err?.name === "AbortError") {
      throw new ApiError("Request timed out. Please try again.", 504, "TIMEOUT");
    }
    throw new ApiError(
      err?.message || "Network error. Unable to reach the server.",
      0,
      "NETWORK_ERROR"
    );
  } finally {
    clearTimeout(timer);
  }
}

export function createIdempotencyKey(prefix = "req"): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}:${crypto.randomUUID()}`;
  }
  return `${prefix}:${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
