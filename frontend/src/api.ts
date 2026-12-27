let csrfToken = "";

export async function initializeCsrf(): Promise<void> {
  let response: Response;
  try {
    response = await fetch("/api/csrf/", { credentials: "include" });
  } catch {
    throw new Error("Could not reach the ticketing API to initialize a secure session. Check your connection and try again.");
  }
  if (!response.ok) throw new Error(`Could not initialize secure session (API returned ${response.status}).`);
  let body: { csrfToken: string };
  try {
    body = (await response.json()) as { csrfToken: string };
  } catch {
    throw new Error("The ticketing API returned an invalid secure-session response.");
  }
  csrfToken = body.csrfToken;
}

export async function api<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body) headers.set("Content-Type", "application/json");
  if (csrfToken && options.method && options.method !== "GET") headers.set("X-CSRFToken", csrfToken);
  let response: Response;
  try {
    response = await fetch(url, { ...options, headers, credentials: "include" });
  } catch {
    throw new Error("Could not reach the ticketing API. Check your connection and try again.");
  }
  if (response.status === 204) return undefined as T;
  let body: T & { error?: string; detail?: string };
  try {
    body = (await response.json()) as T & { error?: string; detail?: string };
  } catch {
    throw new Error(`The ticketing API returned an invalid response (${response.status}).`);
  }
  if (!response.ok) {
    const error = new Error(body.error ?? body.detail ?? `Request failed (${response.status}).`) as Error & { status?: number; body?: unknown };
    error.status = response.status;
    error.body = body;
    throw error;
  }
  return body;
}

export function jsonBody(value: unknown): string {
  return JSON.stringify(value);
}
