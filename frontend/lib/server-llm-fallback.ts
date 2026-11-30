import { cookies } from "next/headers";
import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";

/**
 * 服务端兜底 LLM / 生图 key 的发放策略：
 * 只有用公司邮箱（默认 able-elec.com）登录的用户才能使用服务端兜底 key；
 * 未登录或其它邮箱域名的用户必须自带 key。
 * 可通过环境变量 LLM_FALLBACK_EMAIL_DOMAINS 覆盖（逗号分隔）。
 */
const DEFAULT_ALLOWED_DOMAINS = "able-elec.com";

export function parseAllowedFallbackDomains(raw = process.env.LLM_FALLBACK_EMAIL_DOMAINS): string[] {
    return (raw || DEFAULT_ALLOWED_DOMAINS)
        .split(",")
        .map((domain) => domain.trim().toLowerCase().replace(/^@/, ""))
        .filter(Boolean);
}

export function isFallbackEligibleEmail(
    email: string | null | undefined,
    allowedDomains: string[] = parseAllowedFallbackDomains()
): boolean {
    const normalized = (email || "").trim().toLowerCase();
    const at = normalized.lastIndexOf("@");
    if (at <= 0) return false;
    const domain = normalized.slice(at + 1);
    return allowedDomains.some((allowed) => domain === allowed || domain.endsWith(`.${allowed}`));
}

async function readUserEmailFromBearer(request?: Request): Promise<string | null> {
    const authHeader = request?.headers.get("authorization");
    if (!authHeader?.startsWith("Bearer ")) return null;
    const token = authHeader.replace("Bearer ", "").trim();
    if (!token) return null;
    try {
        const supabase = createClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
        );
        const { data, error } = await supabase.auth.getUser(token);
        if (error || !data.user) return null;
        return data.user.email || null;
    } catch {
        return null;
    }
}

async function readUserEmailFromCookies(): Promise<string | null> {
    try {
        const cookieStore = await cookies();
        const supabase = createServerClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
            {
                cookies: {
                    getAll() {
                        return cookieStore.getAll();
                    },
                    setAll(cookiesToSet) {
                        try {
                            cookiesToSet.forEach(({ name, value, options }) =>
                                cookieStore.set(name, value, options)
                            );
                        } catch {
                        }
                    },
                },
            }
        );
        const { data } = await supabase.auth.getUser();
        return data.user?.email || null;
    } catch {
        return null;
    }
}

export async function canUseServerLlmFallback(request?: Request): Promise<boolean> {
    const email = (await readUserEmailFromBearer(request)) || (await readUserEmailFromCookies());
    return isFallbackEligibleEmail(email);
}

/**
 * 用户自带 key 优先；没有时才在符合邮箱域名条件的情况下使用服务端兜底 key。
 */
export async function resolveLlmApiKey(
    providedKey: string | null | undefined,
    request?: Request
): Promise<string> {
    const ownKey = (providedKey || "").trim();
    if (ownKey) return ownKey;
    if (await canUseServerLlmFallback(request)) {
        return (process.env.LLM_API_KEY || "").trim();
    }
    return "";
}
