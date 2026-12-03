const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export const validateHubUrl = (input: string, allowInsecureRemote = false): string => {
  if (input.length === 0 || /[\u0000-\u0020\u007f\\]/.test(input)) throw new Error("Enter a valid Hub URL without spaces or control characters");
  let parsed: URL;
  try { parsed = new URL(input); }
  catch { throw new Error("Enter a valid Hub URL, such as https://hub.example.com"); }
  if (parsed.username || parsed.password || parsed.hash || parsed.search || parsed.pathname !== "/") throw new Error("Hub URL must contain only an origin; credentials, paths, query strings, and fragments are not allowed");
  const loopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && (loopback || allowInsecureRemote))) {
    throw new Error("Remote Hub URLs must use HTTPS. HTTP is allowed for localhost, or pass --allow-insecure-remote explicitly");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("Hub URL must use HTTPS or HTTP on localhost");
  return parsed.origin;
};
