import { EmployeeExpertsError } from "./employee-experts.js";

export interface UserInfoConfig {
  issuer: string;
  orgId: string;
  endpoint?: string;
  discovery?: string;
  workNoClaim: string;
  nameClaim: string;
  timeoutMs: number;
}

function rejectUserInfo(): never {
  throw new EmployeeExpertsError("EXPERT_AUTH_INVALID", "Employee identity could not be verified.");
}

function userInfoUnavailable(): never {
  throw new EmployeeExpertsError("EXPERT_DIRECTORY_UNAVAILABLE", "IAM UserInfo is unavailable.");
}

function userInfoUrl(value: unknown) {
  if (typeof value !== "string" || !URL.canParse(value)) return userInfoUnavailable();
  const parsed = new URL(value);
  if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) userInfoUnavailable();
  return parsed;
}

async function readUserInfoJson(target: URL, signal: AbortSignal, token?: string) {
  try {
    const response = await fetch(target, {
      method: "GET", redirect: "error", signal,
      headers: { Accept: "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      if (token && [400, 401, 403].includes(response.status)) rejectUserInfo();
      userInfoUnavailable();
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 524288) userInfoUnavailable();
      chunks.push(Buffer.from(chunk));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) userInfoUnavailable();
    return body as Record<string, unknown>;
  } catch (error) {
    if (error instanceof EmployeeExpertsError) throw error;
    return userInfoUnavailable();
  }
}

export async function verifyEmployeeProfile(config: UserInfoConfig, input: {
  issuer?: string; workNo?: string; name?: string; subject_token?: string;
}) {
  const token = input.subject_token;
  const legacy = input.issuer !== undefined || input.workNo !== undefined || input.name !== undefined;
  if ((legacy && (input.issuer !== config.issuer || !input.workNo?.trim() || !input.name?.trim())) ||
      !token || /\s/.test(token)) rejectUserInfo();
  const signal = AbortSignal.timeout(config.timeoutMs);
  let target: URL;
  if (config.endpoint) {
    target = userInfoUrl(config.endpoint);
  } else {
    const discovery = await readUserInfoJson(userInfoUrl(config.discovery), signal);
    if (discovery.issuer !== config.issuer) userInfoUnavailable();
    target = userInfoUrl(discovery.userinfo_endpoint);
    // Cross-origin installations must pin the UserInfo URL in server configuration.
    if (target.search || target.origin !== userInfoUrl(config.issuer).origin) userInfoUnavailable();
  }
  const body = await readUserInfoJson(target, signal, token);
  const number = body[config.workNoClaim];
  const display = body[config.nameClaim];
  if ((body.iss !== undefined && body.iss !== config.issuer) ||
      typeof number !== "string" || typeof display !== "string" ||
      !display.trim() ||
      (legacy && (number.trim() !== input.workNo?.trim() || display.trim() !== input.name?.trim())) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(number.trim()) ||
      display.trim().length > 128 || /\p{Cc}/u.test(display.trim())) rejectUserInfo();
  return { workNo: number.trim(), name: display.trim() };
}
