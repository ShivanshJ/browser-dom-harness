const LOCAL_HOST_PATTERN = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i;
const HOST_PORT_PATTERN = /^[a-zA-Z0-9.-]+:\d+(?:\/|$)/;
const HAS_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export function normalizeTargetUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  let candidate = trimmed;
  if (LOCAL_HOST_PATTERN.test(candidate)) {
    candidate = `http://${candidate}`;
  } else if (!HAS_SCHEME_PATTERN.test(candidate) || HOST_PORT_PATTERN.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

