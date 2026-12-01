export function httpUrl(value: string): URL | null {
  const url = URL.parse(value);
  return url?.protocol === "http:" || url?.protocol === "https:" ? url : null;
}

export function localhostCandidates(target: string): string[] {
  const url = httpUrl(target);
  if (!url || url.username || url.password || !["localhost", "127.0.0.1", "[::1]", "0.0.0.0"].includes(url.hostname)) {
    return [target];
  }
  const candidates = [target];
  for (const host of ["127.0.0.1", "[::1]"]) {
    if (host === url.hostname) continue;
    const alt = new URL(url);
    alt.hostname = host;
    candidates.push(alt.href);
  }
  return candidates;
}

export function navigationErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  if ("code" in error && typeof error.code === "string") return error.code;
  return /^ERR_[A-Z_]+\b/.exec(error.message)?.[0];
}

export function matchesNavigationUrl(a: string, b: string): boolean {
  return a === b || (URL.parse(a)?.href ?? a) === (URL.parse(b)?.href ?? b);
}

export function isLoopbackConnectionFailure(error: unknown, candidate: string): boolean {
  const code = navigationErrorCode(error);
  if (code !== "ERR_CONNECTION_REFUSED" && code !== "ERR_ADDRESS_UNREACHABLE") return false;
  // Electron's loadURL rejection carries the validated URL, which may be a remote redirect.
  return !(error instanceof Error && "url" in error && typeof error.url === "string") ||
    matchesNavigationUrl(error.url, candidate);
}
