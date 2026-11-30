export { toPlatformVocabularies } from "../oral-training/vocabulary";
/**
 * 训练配置注入器 - polymas 平台 API 封装
 *
 * 所有请求通过 Next.js API Route (/api/training-inject/proxy) 代理转发
 */

import { PolymasCredentials, PolymasScriptStep, PolymasScriptFlow } from "./types";
import type {
    DigitalHumanAgeGroup,
    DigitalHumanGender,
} from "./voice-selection";

const POLYMAS_CLOUDAPI_ROOT = "https://cloudapi.polymas.com";
const POLYMAS_ABILITY_TRAIN_PATH = "teacher-course/abilityTrain";
const POLYMAS_AI_TOOLS_PATH = "ai-tools";
const POLYMAS_AI_PROFILE_PATH = "ai-profile";
const POLYMAS_RESOURCE_PATH = "basic-resource";
const POLYMAS_TEACHING_CENTER_AI_PATH = "teachingCenterAi";

/**
 * 解析当前凭证指向的平台 API 根地址。
 * 官方平台为 https://cloudapi.polymas.com；学校定制化平台（如 https://aic.sysu.edu.cn）
 * 将同一套服务挂载在 {origin}/cloud 前缀下（页面 origin 与 API 同域）。
 */
export function resolveCloudapiRoot(
    credentials?: Pick<PolymasCredentials, "apiOrigin"> | null
): string {
    const raw = String(credentials?.apiOrigin || "").trim().replace(/\/+$/, "");
    if (!raw) return POLYMAS_CLOUDAPI_ROOT;
    try {
        const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
        // 官方域名（含子域）始终走默认 cloudapi
        if (/(^|\.)polymas\.com$/i.test(url.hostname)) return POLYMAS_CLOUDAPI_ROOT;
        return `${url.origin}/cloud`;
    } catch {
        return POLYMAS_CLOUDAPI_ROOT;
    }
}

function resolvePolymasApiBase(credentials: PolymasCredentials, path: string): string {
    return `${resolveCloudapiRoot(credentials)}/${path}`;
}
const DEFAULT_SCRIPT_MODEL_ID = "deepseek-v4.1-flash-1017";
const DEFAULT_DIGITAL_HUMAN_USER_NID =
    process.env.POLYMAS_DIGITAL_HUMAN_USER_NID || "XnRLWOeg6H";
const DEFAULT_AGENT_ID = process.env.POLYMAS_DEFAULT_AGENT_ID || "Tg3LpKo28D";
const DEFAULT_AGENT_VOICE_ID =
    process.env.POLYMAS_DEFAULT_AGENT_VOICE_ID || "zh_male_qingcang_mars_bigtts";
const DEFAULT_AVATAR_NID = process.env.POLYMAS_DEFAULT_AVATAR_NID || "hnuOVqMu8b";
const POLYMAS_COMPAT_IMAGE_ENDPOINT =
    process.env.POLYMAS_COMPAT_IMAGE_ENDPOINT ||
    process.env.POLYMAS_OPENAI_IMAGE_ENDPOINT ||
    "https://llm-service-beta.polymas.com/api/openai/v1/images/generations";
const POLYMAS_DALLE_IMAGE_ENDPOINT =
    process.env.POLYMAS_DALLE_IMAGE_ENDPOINT ||
    "https://llm-service.polymas.com/api/openai/v1/images/generations";
const ARK_IMAGE_ENDPOINT = process.env.ARK_IMAGE_ENDPOINT || "https://ark.cn-beijing.volces.com/api/v3/images/generations";
const ARK_IMAGE_MODEL = process.env.ARK_IMAGE_MODEL || "gpt-image-2.5-flare";
const POLYMAS_IMAGE_FALLBACK_API_KEY =
    process.env.POLYMAS_IMAGE_FALLBACK_API_KEY ||
    process.env.LLM_API_KEY ||
    "";

type ImageProvider = "cloudapi" | "openai";
const DEFAULT_IMAGE_PROVIDER_PRIORITY: ImageProvider[] = ["cloudapi", "openai"];

const DEFAULT_BG_IMAGE_REQUIREMENT = "专业写实教学场景背景图，严格16:9横版宽屏构图，单一完整场景，画面干净稳定，适合作为课程阶段背景；禁止拼贴、多宫格、海报排版、极端透视、鱼眼、抽象艺术、卡通漫画；无任何文字、英文单词、logo、字幕、水印，尽量不要出现西方面孔和元素";
const DEFAULT_COVER_STYLE_REQUIREMENT = "专业、简洁、写实的课程封面图，严格16:9横版宽屏构图，主体明确、构图完整、画面克制；禁止拼贴、多宫格、海报排版、卡通漫画、抽象风格；无任何文字、英文单词、logo、水印，尽量不要出现西方面孔和元素";
const DEFAULT_LANDSCAPE_IMAGE_SIZE = "2560x1440";
const DEFAULT_AVATAR_IMAGE_SIZE =
    process.env.POLYMAS_AVATAR_IMAGE_SIZE || "1920x1920";
const CLOUDAPI_PROBE_PAYLOAD = {
    trainName: "生图连通性测试",
    trainDescription: "用于检测当前平台凭证下 cloudapi 生图接口是否可用",
    stageName: "接口预检查",
    stageDescription: "生成一张专业、简洁、16:9 横版教学场景背景图，无任何文字和英文单词",
};

const IMAGE_GENERATE_TIMEOUT_MS = 90000;
const OPENAI_COMPAT_IMAGE_TIMEOUT_MS = 120000;
const COVER_GENERATE_TIMEOUT_MS = 90000;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 90000;
const IMAGE_UPLOAD_TIMEOUT_MS = 60000;

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, {
            ...init,
            signal: controller.signal,
        });
    } finally {
        clearTimeout(timer);
    }
}

function buildBackgroundFallbackPrompt(params: {
    trainName: string;
    trainDescription: string;
    stageName: string;
    stageDescription: string;
    backgroundStylePrompt?: string;
}): string {
    return [
        `训练任务：${params.trainName}`,
        `任务描述：${params.trainDescription}`,
        `阶段：${params.stageName}`,
        `阶段描述：${params.stageDescription}`,
        ...(params.backgroundStylePrompt ? [`背景风格要求：${params.backgroundStylePrompt}`] : []),
        `要求：${DEFAULT_BG_IMAGE_REQUIREMENT}`,
    ].join("\n");
}

function buildCoverFallbackPrompt(params: {
    trainName: string;
    trainDescription: string;
    coverStylePrompt?: string;
}): string {
    return [
        `课程名称：${params.trainName}`,
        `课程简介：${params.trainDescription}`,
        `封面风格要求：${params.coverStylePrompt || DEFAULT_COVER_STYLE_REQUIREMENT}`,
    ].join("\n");
}

function buildDigitalHumanAvatarPrompt(params: {
    trainName: string;
    trainDescription: string;
    trainerName: string;
    stageName: string;
    stageDescription: string;
    avatarGender?: DigitalHumanGender;
    avatarAgeGroup?: DigitalHumanAgeGroup;
    avatarStylePrompt?: string;
}): string {
    const genderRequirement = params.avatarGender === "female"
        ? "The visible person must be female. Do not generate a male person."
        : params.avatarGender === "male"
            ? "The visible person must be male. Do not generate a female person."
            : "Keep the visible person's gender consistent with the role description.";
    const ageRequirement = params.avatarAgeGroup === "child"
        ? "The visible person must be a child. Do not generate an adult or elderly person."
        : params.avatarAgeGroup === "senior"
            ? "The visible person must be an elderly adult. Do not generate a child or young adult."
            : params.avatarAgeGroup === "adult"
                ? "The visible person must be an adult. Do not generate a child or childlike face."
                : "Keep the mentor's age group consistent with the role description.";
    return [
        "Create a realistic human role portrait headshot, not a background scene.",
        "The image must contain exactly one person with a clearly visible head, face, neck, and shoulders.",
        genderRequirement,
        ageRequirement,
        "The person's head and upper body should be centered and occupy most of the image, like a formal profile avatar.",
        "Use a clean plain studio background or softly blurred office background.",
        "Do not create an empty room, classroom, meeting room, interior design scene, object, icon, landscape, cartoon mascot, text, logo, watermark, poster, or multi-person image.",
        `Training task: ${params.trainName}`,
        `Task description: ${params.trainDescription}`,
        `Mentor / digital human role name: ${params.trainerName}`,
        `Related stage: ${params.stageName}`,
        `Stage goal: ${params.stageDescription}`,
        params.avatarStylePrompt
            ? `Additional avatar style requirement: ${params.avatarStylePrompt}`
            : params.avatarAgeGroup === "child"
                ? "Additional avatar style requirement: age-appropriate child role portrait, natural, friendly, realistic, suitable for a course training scenario."
                : "Additional avatar style requirement: professional teaching role avatar, friendly, trustworthy, realistic, suitable for a course training scenario.",
        params.avatarGender === "female"
            ? "Final gender constraint: the visible person must be female, matching the selected female voice."
            : params.avatarGender === "male"
                ? "Final gender constraint: the visible person must be male, matching the selected male voice."
                : "Final gender constraint: the visible person's gender must match the role description.",
        params.avatarAgeGroup === "child"
            ? "Final age constraint: the visible person and selected voice must both be child age."
            : params.avatarAgeGroup === "senior"
                ? "Final age constraint: the visible person and selected voice must both be senior age."
                : params.avatarAgeGroup === "adult"
                    ? "Final age constraint: the visible person and selected voice must both be adult age; never childlike."
                    : "Final age constraint: the visible person's age must match the role description.",
        "Final hard constraint: this must be a portrait of the human role with a visible head. If the scene does not contain a human head and face, it is wrong.",
    ].join("\n");
}

function safeDecodeURIComponent(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function normalizeUserNidKey(key: string): string {
    return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isLikelyUserNid(value: unknown): value is string {
    const text = String(value || "").trim();
    return /^[A-Za-z0-9_-]{6,40}$/.test(text);
}

function findUserNidInObject(value: unknown): string {
    if (!value || typeof value !== "object") return "";

    const stack: unknown[] = [value];
    const seen = new Set<unknown>();
    while (stack.length > 0) {
        const current = stack.pop();
        if (!current || typeof current !== "object" || seen.has(current)) continue;
        seen.add(current);

        for (const [key, entryValue] of Object.entries(current as Record<string, unknown>)) {
            const normalizedKey = normalizeUserNidKey(key);
            if (normalizedKey === "usernid" && isLikelyUserNid(entryValue)) {
                return String(entryValue).trim();
            }
            if (entryValue && typeof entryValue === "object") {
                stack.push(entryValue);
            }
        }
    }

    return "";
}

function extractUserNidFromCookie(cookie: string): string {
    const pairs = String(cookie || "").split(";");
    for (const pair of pairs) {
        const separatorIndex = pair.indexOf("=");
        if (separatorIndex === -1) continue;

        const key = pair.slice(0, separatorIndex).trim();
        const value = safeDecodeURIComponent(pair.slice(separatorIndex + 1).trim());
        const normalizedKey = normalizeUserNidKey(key);

        if (normalizedKey === "usernid" && isLikelyUserNid(value)) {
            return value.trim();
        }

        if (value.startsWith("{") || value.startsWith("[")) {
            try {
                const nested = JSON.parse(value);
                const nestedUserNid = findUserNidInObject(nested);
                if (nestedUserNid) return nestedUserNid;
            } catch {
                // ignore non-JSON cookie values
            }
        }
    }

    return "";
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
    const raw = String(token || "").trim().replace(/^Bearer\s+/i, "");
    const payload = raw.split(".")[1];
    if (!payload) return null;

    try {
        const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
        const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
        const decoded = typeof atob === "function" ? atob(padded) : "";
        if (!decoded) return null;
        const utf8 = safeDecodeURIComponent(
            decoded
                .split("")
                .map((char) => `%${char.charCodeAt(0).toString(16).padStart(2, "0")}`)
                .join("")
        );
        return JSON.parse(utf8);
    } catch {
        return null;
    }
}

const loginUserNidCache = new WeakMap<PolymasCredentials, Promise<string>>();

async function directGetRequestTo<T = unknown>(
    baseUrl: string,
    apiPath: string,
    credentials: PolymasCredentials
): Promise<{ success: boolean; data?: T; error?: string }> {
    const targetUrl = `${baseUrl}/${apiPath.replace(/^\/+/, "")}`;

    const res = await fetch(targetUrl, {
        method: "GET",
        headers: {
            Accept: "application/json, text/plain, */*",
            Authorization: credentials.authorization,
            Cookie: credentials.cookie,
            "User-Agent":
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
        },
    });

    if (!res.ok) {
        const rawText = await res.text().catch(() => "");
        return {
            success: false,
            error: `polymas API 请求失败: ${res.status} ${res.statusText}${rawText ? ` - ${rawText.substring(0, 300)}` : ""}`,
        };
    }

    const result = await res.json();
    if (String(result.code) === "200" || result.success === true) {
        return { success: true, data: result.data };
    }
    return { success: false, error: JSON.stringify(result) };
}

async function getLoginUserNid(credentials: PolymasCredentials): Promise<string> {
    const cached = loginUserNidCache.get(credentials);
    if (cached) return cached;

    const promise = directGetRequestTo<PolymasLoginUserInfo>(
        resolvePolymasApiBase(credentials, POLYMAS_TEACHING_CENTER_AI_PATH),
        "user/getLoginUserInfo",
        credentials
    ).then((result) => {
        if (!result.success) {
            console.warn("[polymas-user] getLoginUserInfo 获取当前账号失败:", result.error);
            return "";
        }

        const userId = String(result.data?.userId || "").trim();
        return isLikelyUserNid(userId) ? userId : "";
    }).catch((error) => {
        console.warn("[polymas-user] getLoginUserInfo 获取当前账号异常:", error);
        return "";
    });

    loginUserNidCache.set(credentials, promise);
    return promise;
}

async function resolvePolymasUserNid(credentials: PolymasCredentials, explicitUserNid?: string): Promise<string> {
    const fromLoginUserInfo = await getLoginUserNid(credentials);
    if (fromLoginUserInfo) return fromLoginUserInfo;

    const fromParam = String(explicitUserNid || "").trim();
    if (fromParam) return fromParam;

    const fromCredentials = String(credentials.userNid || "").trim();
    if (fromCredentials) return fromCredentials;

    const fromCookie = extractUserNidFromCookie(credentials.cookie);
    if (fromCookie) return fromCookie;

    const jwtPayload = decodeJwtPayload(credentials.authorization);
    const fromJwt = findUserNidInObject(jwtPayload);
    if (fromJwt) return fromJwt;

    console.warn("[polymas-user] 未能从当前凭证解析 userNid，使用默认兜底值。若切换账号，请在注入凭证中填写当前账号 userNid。");
    return DEFAULT_DIGITAL_HUMAN_USER_NID;
}

/**
 * 直接请求 polymas API（此模块仅在 Next.js 服务端 route.ts 中调用，
 * 无 CORS 问题，不需要走 /api/training-inject/proxy 代理）
 */
async function directRequest<T = unknown>(
    apiPath: string,
    payload: Record<string, unknown>,
    credentials: PolymasCredentials
): Promise<{ success: boolean; data?: T; error?: string }> {
    return directRequestTo<T>(resolvePolymasApiBase(credentials, POLYMAS_ABILITY_TRAIN_PATH), apiPath, payload, credentials);
}

async function directRequestTo<T = unknown>(
    baseUrl: string,
    apiPath: string,
    payload: Record<string, unknown>,
    credentials: PolymasCredentials
): Promise<{ success: boolean; data?: T; error?: string }> {
    const targetUrl = `${baseUrl}/${apiPath.replace(/^\/+/, "")}`;

    const res = await fetch(targetUrl, {
        method: "POST",
        headers: {
            "Content-Type": "application/json; charset=utf-8",
            Authorization: credentials.authorization,
            Cookie: credentials.cookie,
            "User-Agent":
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
        },
        body: JSON.stringify(payload),
    });

    if (!res.ok) {
        const rawText = await res.text().catch(() => "");
        return {
            success: false,
            error: `polymas API 请求失败: ${res.status} ${res.statusText}${rawText ? ` - ${rawText.substring(0, 300)}` : ""}`,
        };
    }

    const result = await res.json();
    if (String(result.code) === "200" || result.success === true) {
        return { success: true, data: result.data };
    }
    return { success: false, error: JSON.stringify(result) };
}

interface ScriptStepMutationData {
    stepExtProperty?: Record<string, unknown>;
    stepName: string;
    description: string;
    prologue: string;
    modelId: string;
    llmPrompt: string;
    trainerName: string;
    interactiveRounds: number;
    // 关闭形象绑定时仍保留语音引擎参数，避免平台拒绝节点配置。
    injectDigitalHuman?: boolean;
    agentId: string;
    agentVoiceId?: string;
    avatarNid: string;
    scriptStepCover: Record<string, unknown>;
    backgroundTheme?: string | null;
    customDigitalHuman?: string | null;
    isSkipStep?: number | string;
    knowledgeBaseId?: string | null;
    knowledgeBaseSwitch?: number;
    searchEngineSwitch?: number;
}

export interface OwnerDigitalHuman {
    customNid?: string;
    digitalHumanName?: string;
    digitalHumanAvatarUrl?: string;
    avatarNid?: string;
    voiceNid?: string;
    voiceParam?: string;
    bigModelVoiceParam?: string;
    voiceName?: string;
    voiceIntroduce?: string;
    voiceAvatarUrl?: string;
    voiceAudioUrl?: string;
    libraryFolderType?: string;
    libraryFolderId?: string;
    bizId?: string;
    type?: string;
    createTime?: string;
}

export interface OwnerVoiceTraining {
    nid?: string;
    voiceNid?: string;
    voiceTemplateNid?: string;
    templateNid?: string;
    voiceId?: string;
    id?: string;
    bizId?: string;
    voiceName?: string;
    name?: string;
    voiceTone?: string;
    templateName?: string;
    voiceTemplateName?: string;
    displayName?: string;
    title?: string;
    bigModelVoiceParam?: string;
    voiceType?: string;
    type?: string;
    modelVoiceParam?: string;
    ttsParam?: string;
    voiceCode?: string;
    voiceParam?: string;
    param?: string;
    streamingParam?: string;
    speaker?: string;
    voiceIntroduce?: string;
    introduce?: string;
    description?: string;
    voiceDescription?: string;
    voiceDesc?: string;
    desc?: string;
    remark?: string;
    language?: string;
    locale?: string;
    gender?: string;
    speakerGender?: string;
    sex?: string;
    voiceAvatarUrl?: string;
    voiceAudioUrl?: string;
    voiceTemplateType?: string;
}

interface PolymasLoginUserInfo {
    userId?: string;
    userName?: string;
    zhsUid?: string;
    zhsUuid?: string;
}

function buildScriptStepDetailDTO(stepData: ScriptStepMutationData, trainSubType: "ability" | "oral" = "ability"): Record<string, unknown> {
    const scriptStepCover = stepData.scriptStepCover || {};
    const coverFileId = typeof scriptStepCover.fileId === "string" ? scriptStepCover.fileId : "";
    const backgroundTheme = stepData.backgroundTheme || coverFileId || null;

    return {
        nodeType: "SCRIPT_NODE",
        stepName: stepData.stepName,
        isSkipStep: stepData.isSkipStep ?? 1,
        endStrategy: 2,
        interactiveRounds: Number(stepData.interactiveRounds) || 0,
        agentId: stepData.agentId || DEFAULT_AGENT_ID,
        agentVoiceId: stepData.agentVoiceId || DEFAULT_AGENT_VOICE_ID,
        avatarNid: stepData.injectDigitalHuman === false ? "" : (stepData.avatarNid || DEFAULT_AVATAR_NID),
        backgroundTheme,
        contentSkip: 0,
        customDigitalHuman: stepData.injectDigitalHuman === false ? null : (stepData.customDigitalHuman || null),
        description: stepData.description,
        digitalHumanType: null,
        historyRecordNum: -1,
        isTransition: 0,
        knowledgeBaseId: stepData.knowledgeBaseId || "",
        knowledgeBaseSwitch: stepData.knowledgeBaseSwitch ?? 1,
        knowledgeResourceList: [],
        llmPrompt: stepData.llmPrompt,
        modelId:  DEFAULT_SCRIPT_MODEL_ID,
        projectId: "",
        prologue: stepData.prologue,
        refResourceDesc: 0,
        scriptBackgroundType: "image",
        scriptStepCover,
        scriptStepResourceList: [],
        searchEngineSwitch: stepData.searchEngineSwitch ?? 1,
        stepExtProperty: trainSubType === "oral" ? {
            backgroundMusic: { fileId: null, fileName: null, fileUrl: null },
            transitionDescription: "",
            useTransitionDescriptionAsAudio: false,
            transitionVideo: { fileId: null, fileName: null, fileUrl: null },
            useVideoOriginalSoundAsAudio: false,
            resources: [{ nid: "", category: "未分类", list: [] }],
            ...stepData.stepExtProperty,
            keyVocabularies: stepData.stepExtProperty?.keyVocabularies || [],
            backgroundTheme,
        } : {
            trainSubType,
            resources: [{ nid: "", category: "未分类", list: [] }],
            bgMediaType: 1,
            bgMediaVolume: 80,
            bgMusic: {},
            bgMusicVolume: 30,
            transitionBgMedia: null,
            transitionBgMediaType: 1,
            transitionBgMediaVolume: 30,
            useTransitionBgMediaTransition: 0,
            transitionBgMusic: null,
            transitionBgMusicVolume: 30,
            flowAsideContent: "",
            flowAsideVoiceType: null,
            flowAsideVoiceNid: null,
            flowAsideVoiceSpeed: 50,
            flowAsideVoiceVolume: 30,
            flowAsideMp3Url: "",
            hideSubtitle: 0,
            useAsideTransition: 0,
        },
        trainSubType,
        trainerName: stepData.trainerName,
        transitionDescriptionUrl: null,
        useTransitionDescriptionAsAudio: false,
        useVideoOriginalSoundAsAudio: false,
        videoSwitch: 0,
        whiteBoardSwitch: 0,
    };
}

// ─── AI 工具接口 ────────────────────────────────────────────────────

/** 背景图生成结果 */
export interface BgImageResult {
    fileId: string;
    fileUrl: string;
}

export interface ProviderProbeResult {
    ok: boolean;
    error?: string;
    fileId?: string;
    fileUrl?: string;
}

async function requestCloudapiImageGeneration(
    payload: {
        trainName: string;
        trainDescription: string;
        stageName: string;
        stageDescription: string;
    },
    credentials: PolymasCredentials,
    timeoutMs: number
): Promise<ProviderProbeResult> {
    try {
        const res = await fetchWithTimeout(`${resolvePolymasApiBase(credentials, POLYMAS_AI_TOOLS_PATH)}/image/generate`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json; charset=utf-8",
                Authorization: credentials.authorization,
                Cookie: credentials.cookie,
                "User-Agent":
                    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
            },
            body: JSON.stringify(payload),
        }, timeoutMs);

        if (!res.ok) {
            const rawText = await res.text().catch(() => "");
            return {
                ok: false,
                error: `cloudapi 请求失败: ${res.status} ${res.statusText}${rawText ? ` - ${rawText.substring(0, 160)}` : ""}`,
            };
        }

        const result = await res.json();
        if (result.code === 200 || result.success === true) {
            const fileUrl = extractImageUrlFromData(result.data);
            const fileId = typeof result?.data?.fileId === "string" ? result.data.fileId : "";
            if (fileUrl) {
                return {
                    ok: true,
                    fileId: fileId || undefined,
                    fileUrl,
                };
            }
            return {
                ok: false,
                error: "cloudapi 返回成功，但缺少可用图片地址",
            };
        }

        return {
            ok: false,
            error: String(result?.msg || result?.message || result?.error || "cloudapi 生图失败"),
        };
    } catch (error) {
        return {
            ok: false,
            error: error instanceof Error ? error.message : "cloudapi 生图探测失败",
        };
    }
}

export async function probeCloudapiImageGeneration(credentials: PolymasCredentials): Promise<ProviderProbeResult> {
    return requestCloudapiImageGeneration(CLOUDAPI_PROBE_PAYLOAD, credentials, IMAGE_GENERATE_TIMEOUT_MS);
}

function extractImageUrlFromData(data: any): string | null {
    if (!data || typeof data !== "object") return null;
    return (
        data.ossUrl ||
        data.fileUrl ||
        data.imageUrl ||
        data.url ||
        null
    );
}

function normalizeApiKey(raw?: string): string {
    const value = String(raw || "").trim().replace(/^['"]|['"]$/g, "");
    if (!value) return "";
    return value.replace(/^Bearer\s+/i, "").trim();
}

function deriveImageEndpointFromLlmApiUrl(llmApiUrl?: string): string | undefined {
    const url = String(llmApiUrl || "").trim();
    if (!url) return undefined;
    return url.replace(/\/chat\/completions\/?$/i, "/images/generations");
}

function normalizeEndpoint(url?: string): string {
    const raw = String(url || "").trim();
    if (!raw) return "";
    if (/^https?:\/\//i.test(raw)) {
        try {
            const parsed = new URL(raw);
            if (parsed.protocol === "http:" && parsed.hostname.toLowerCase().endsWith("polymas.com")) {
                parsed.protocol = "https:";
                return parsed.toString();
            }
        } catch {
            // Keep the original value if URL parsing fails.
        }
        return raw;
    }
    return `https://${raw.replace(/^\/\//, "")}`;
}

function isDalleImageModel(model?: string): boolean {
    return /^dall-e/i.test(String(model || "").trim());
}

function isSeedreamImageModel(model?: string): boolean {
    return /^doubao-seedream-/i.test(String(model || "").trim());
}

function isGptImageModel(model?: string): boolean {
    return /^gpt-image/i.test(String(model || "").trim());
}

function isGptImage2Model(model?: string): boolean {
    return /^gpt-image-2(?:$|[.-])/i.test(String(model || "").trim());
}

const GPT_IMAGE_STANDARD_SIZES = ["1024x1024", "1024x1536", "1536x1024", "auto"];

function buildGptImageRequestSize(model: string, landscape: boolean, imageSize?: string): string {
    const requested = String(imageSize || "").trim();
    if (GPT_IMAGE_STANDARD_SIZES.includes(requested)) return requested;
    // gpt-image-2 支持 16:9 宽屏；gpt-image-1.x 只接受标准尺寸，否则平台返回 Invalid size。
    if (isGptImage2Model(model)) return landscape ? DEFAULT_LANDSCAPE_IMAGE_SIZE : "1024x1024";
    return landscape ? "1536x1024" : "1024x1024";
}

function buildImageEndpointCandidates(selectedModel: string, preferredEndpoint?: string): string[] {
    const preferred = normalizeEndpoint(preferredEndpoint);
    const candidates = isDalleImageModel(selectedModel)
        ? [
            preferred,
            normalizeEndpoint(POLYMAS_DALLE_IMAGE_ENDPOINT),
        ]
        : [
            preferred,
            normalizeEndpoint(POLYMAS_COMPAT_IMAGE_ENDPOINT),
            normalizeEndpoint(ARK_IMAGE_ENDPOINT),
        ];

    return candidates
        .filter(Boolean)
        .filter((endpoint, index, arr) => arr.indexOf(endpoint) === index);
}

function isArkImageEndpoint(endpoint: string): boolean {
    try {
        const hostname = new URL(endpoint).hostname.toLowerCase();
        return hostname.includes("volces.com") || hostname.includes("volcengine");
    } catch {
        return /volces|volcengine|ark/i.test(endpoint);
    }
}

function isPolymasImageEndpoint(endpoint: string): boolean {
    try {
        return new URL(endpoint).hostname.toLowerCase().endsWith("polymas.com");
    } catch {
        return /polymas/i.test(endpoint);
    }
}

function buildImageApiKeysForEndpoint(endpoint: string, options?: { apiKey?: string; secondaryApiKey?: string; preferredEndpoint?: string; allowServerFallback?: boolean }): string[] {
    const normalizedEndpoint = normalizeEndpoint(endpoint);
    const userApiKey = normalizeApiKey(options?.apiKey);
    // 服务端兜底 key 只发给公司邮箱登录用户（由路由层判定后传入），其余用户只能用自带 key。
    const allowServerFallback = options?.allowServerFallback === true;
    const polymasFallbackApiKey = allowServerFallback
        ? normalizeApiKey(options?.secondaryApiKey || POLYMAS_IMAGE_FALLBACK_API_KEY)
        : "";
    const envArkApiKey = allowServerFallback ? normalizeApiKey(process.env.ARK_API_KEY) : "";

    if (isArkImageEndpoint(normalizedEndpoint)) {
        // 网关 key 与方舟 key 是同一个 sk key，用户自带 key 也要打到方舟端点。
        return [userApiKey, envArkApiKey]
            .filter(Boolean).filter((key, index, arr) => arr.indexOf(key) === index);
    }

    if (isPolymasImageEndpoint(normalizedEndpoint)) {
        return [userApiKey, polymasFallbackApiKey]
            .filter(Boolean)
            .filter((key, index, arr) => arr.indexOf(key) === index);
    }

    return [userApiKey, polymasFallbackApiKey, envArkApiKey]
        .filter(Boolean)
        .filter((key, index, arr) => arr.indexOf(key) === index);
}

function buildImageAuthHeaderStrategies(endpoint: string, apiKey: string): Array<Record<string, string>> {
    if (isArkImageEndpoint(endpoint)) {
        return [{ Authorization: `Bearer ${apiKey}` }];
    }

    if (isPolymasImageEndpoint(endpoint)) {
        // 平台生图网关用 api-key 能路由全部模型；叠加 Authorization 会被转到未部署部分模型的网关。
        return [
            { "api-key": apiKey },
            { Authorization: `Bearer ${apiKey}` },
            { "api-key": apiKey, Authorization: `Bearer ${apiKey}` },
        ];
    }

    return [
        { "api-key": apiKey },
        { Authorization: `Bearer ${apiKey}` },
        { "api-key": apiKey, Authorization: `Bearer ${apiKey}` },
    ];
}

function isAbortError(error: unknown): boolean {
    const err = error as { name?: string; code?: number; message?: string };
    return err?.name === "AbortError" || err?.code === 20 || /aborted/i.test(String(err?.message || ""));
}

function extractGeneratedImageFileUrl(result: any): string | null {
    const first = Array.isArray(result?.data) ? result.data[0] : result?.data;
    const url = first?.url || first?.imageUrl || result?.url;
    if (typeof url === "string" && url.trim()) return url.trim();

    const b64 = first?.b64_json || first?.b64 || result?.b64_json;
    if (typeof b64 === "string" && b64.trim()) {
        const trimmed = b64.trim();
        return trimmed.startsWith("data:")
            ? trimmed
            : `data:image/png;base64,${trimmed}`;
    }

    return null;
}

function parseImageProviderPriority(input?: string | ImageProvider[]): ImageProvider[] {
    if (Array.isArray(input)) {
        const normalized = input
            .map((item) => String(item || "").trim().toLowerCase())
            .map((item) => {
                if (["cloudapi", "cloud", "polymas"].includes(item)) return "cloudapi" as const;
                if (["openai", "ark", "openai-compatible"].includes(item)) return "openai" as const;
                return null;
            })
            .filter(Boolean) as ImageProvider[];
        return normalized;
    }

    const text = String(input || "").trim();
    if (!text) return [];
    const normalized = text
        .split(/[,|>\s]+/)
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean)
        .map((item) => {
            if (["cloudapi", "cloud", "polymas"].includes(item)) return "cloudapi" as const;
            if (["openai", "ark", "openai-compatible"].includes(item)) return "openai" as const;
            return null;
        })
        .filter(Boolean) as ImageProvider[];
    return normalized;
}

function resolveImageProviderPriority(customPriority?: string | ImageProvider[]): ImageProvider[] {
    const envPriority = parseImageProviderPriority(process.env.POLYMAS_IMAGE_PROVIDER_PRIORITY);
    const customParsed = parseImageProviderPriority(customPriority);
    if (customParsed.length > 0) {
        return customParsed;
    }
    if (envPriority.length > 0) {
        return envPriority;
    }
    return DEFAULT_IMAGE_PROVIDER_PRIORITY;
}

function normalizeDalleImageSize(imageSize?: string): string {
    const normalized = String(imageSize || "").trim();
    return ["1024x1024", "1792x1024", "1024x1792"].includes(normalized)
        ? normalized
        : "1024x1024";
}

function extractImageErrorDetail(value: unknown, depth = 0): string {
    if (!value || typeof value !== "object" || depth > 4) return "";
    const error = value as Record<string, unknown>;
    const nested = extractImageErrorDetail(error.error, depth + 1);
    if (nested) return nested;
    for (const detail of [error.message, error.msg, error.error]) {
        if (typeof detail === "string" && detail.trim()) return detail.trim();
    }
    // 平台网关可能把供应商 JSON 错误包在 stackTrace 字符串内。
    if (Array.isArray(error.stackTrace)) {
        for (const entry of error.stackTrace) {
            if (typeof entry !== "string") continue;
            try {
                const detail = extractImageErrorDetail(JSON.parse(entry), depth + 1);
                if (detail) return detail;
            } catch {
                // 忽略包含内部地址的堆栈文本。
            }
        }
    }
    return "";
}

/** 生图鉴权失败（401/403），重试无意义 */
export class ImageAuthError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ImageAuthError";
    }
}

async function generateImageViaArk(
    prompt: string,
    options?: { apiKey?: string; secondaryApiKey?: string; endpoint?: string; cookie?: string; imageModel?: string; timeoutMs?: number; imageSize?: string; watermark?: boolean; throwOnError?: boolean; landscape?: boolean; allowServerFallback?: boolean }
): Promise<{ fileUrl: string } | null> {
    const requestTimeoutMs = Number(options?.timeoutMs) > 0
        ? Number(options?.timeoutMs)
        : IMAGE_GENERATE_TIMEOUT_MS;

    const selectedModel = options?.imageModel || ARK_IMAGE_MODEL;
    const preferredEndpoint = normalizeEndpoint(options?.endpoint);
    const endpointCandidates = buildImageEndpointCandidates(selectedModel, preferredEndpoint);
    const watermark = options?.watermark ?? true;
    const failures: string[] = [];
    const sanitizeDetail = (value: unknown): string => {
        let detail = extractImageErrorDetail(value);
        for (const key of [options?.apiKey, options?.secondaryApiKey, POLYMAS_IMAGE_FALLBACK_API_KEY, process.env.ARK_API_KEY]) {
            if (key) detail = detail.split(key).join("[redacted]");
        }
        return detail.replace(/Bearer\s+\S+|sk-[A-Za-z0-9_-]+/gi, "[redacted]").slice(0, 200);
    };

    for (const endpoint of endpointCandidates) {
        const apiKeys = buildImageApiKeysForEndpoint(endpoint, {
            apiKey: options?.apiKey,
            secondaryApiKey: options?.secondaryApiKey,
            preferredEndpoint,
            allowServerFallback: options?.allowServerFallback,
        });
        let endpointTimedOut = false;

        if (apiKeys.length === 0) {
            console.warn(`[ark-image] ${isArkImageEndpoint(endpoint) ? "未配置 ARK_API_KEY，跳过方舟官方接口" : "未配置生图 API Key，跳过接口"}: ${endpoint}`);
            continue;
        }

        for (const apiKey of apiKeys) {
            const authHeaderStrategies = buildImageAuthHeaderStrategies(endpoint, apiKey);

            const isDalleModel = isDalleImageModel(selectedModel);
            const isSeedreamModel = isSeedreamImageModel(selectedModel);
            const isGptImage = isGptImageModel(selectedModel);
            const landscape = options?.landscape === true;
            const landscapeSize = options?.imageSize || DEFAULT_LANDSCAPE_IMAGE_SIZE;
            const requestBody = isDalleModel
                ? {
                    model: selectedModel,
                    prompt,
                    n: 1,
                    size: landscape ? "1792x1024" : normalizeDalleImageSize(options?.imageSize),
                    quality: "standard",
                }
                : isSeedreamModel
                    ? {
                        model: selectedModel,
                        prompt,
                        size: landscape ? landscapeSize : options?.imageSize || DEFAULT_LANDSCAPE_IMAGE_SIZE,
                        response_format: "url",
                        sequential_image_generation: "disabled",
                        watermark,
                    }
                    : isGptImage
                        ? {
                            model: selectedModel,
                            prompt,
                            size: buildGptImageRequestSize(selectedModel, landscape, options?.imageSize),
                        }
                        : {
                            model: selectedModel,
                            prompt,
                            n: 1,
                            ...(landscape ? { size: landscapeSize } : {}),
                        };

            for (const authHeaders of authHeaderStrategies) {
                try {
                    const headers: Record<string, string> = {
                        "Content-Type": "application/json",
                        ...authHeaders,
                    };
                    if (options?.cookie?.trim()) {
                        headers.Cookie = options.cookie.trim();
                    }

                    const res = await fetchWithTimeout(endpoint, {
                        method: "POST",
                        headers,
                        body: JSON.stringify(requestBody),
                    }, requestTimeoutMs);

                    if (!res.ok) {
                        const txt = await res.text().catch(() => "");
                        console.error("[ark-image] 接口请求失败:", endpoint, res.status, txt.substring(0, 300));
                        let detail = "";
                        try {
                            detail = sanitizeDetail(JSON.parse(txt));
                        } catch {
                            // 网关 HTML 或堆栈不直接回传到页面。
                        }
                        failures.push(`${new URL(endpoint).host} HTTP ${res.status}${detail ? `：${detail}` : ""}`);
                        continue;
                    }

                    const result = await res.json();
                    const fileUrl = extractGeneratedImageFileUrl(result);
                    if (fileUrl) {
                        return { fileUrl };
                    }

                    console.error("[ark-image] 返回数据缺少可用图片字段(url/b64_json):", endpoint, JSON.stringify(result).substring(0, 300));
                    const detail = sanitizeDetail(result);
                    failures.push(`${new URL(endpoint).host} 未返回图片（url/b64_json）${detail ? `：${detail}` : ""}`);
                    continue;
                } catch (err) {
                    if (isAbortError(err)) {
                        console.error(`[ark-image] 接口请求超时（${Math.round(requestTimeoutMs / 1000)}秒）:`, endpoint);
                        failures.push(`${new URL(endpoint).host} 请求超时（${Math.round(requestTimeoutMs / 1000)}秒）`);
                        endpointTimedOut = true;
                        break;
                    }
                    console.error("[ark-image] 请求异常:", endpoint, err);
                    failures.push(`${new URL(endpoint).host} 连接异常`);
                    continue;
                }
            }

            if (endpointTimedOut) {
                break;
            }
        }
    }

    const fallbackModel = "gpt-image-2";
    if (selectedModel !== fallbackModel && failures.some((detail) => /ClosedEndpoint|currently closed|temporarily unavailable|NO_AVAILABLE_DEPLOYMENT|模型未部署|no available channels/i.test(detail))) {
        console.warn(`[ark-image] ${selectedModel} 平台端点不可用，改用 ${fallbackModel} 重试`);
        return generateImageViaArk(prompt, { ...options, imageModel: fallbackModel });
    }

    const uniqueFailures = [...new Set(failures)];
    // 没有任何可用 key（无失败明细）与纯 401/403 一样重试无意义
    const authOnly = uniqueFailures.every((detail) => / HTTP (401|403)\b/.test(detail));
    if (options?.throwOnError) {
        const message = `图片模型 ${selectedModel} 生成失败：${uniqueFailures.join("；") || "未配置可用的生图 API Key"}`;
        throw authOnly ? new ImageAuthError(message) : new Error(message);
    }
    return null;
}

function inferImageFileName(imageUrl: string, mimeType: string): string {
    try {
        const url = new URL(imageUrl);
        const pathName = url.pathname || "";
        const lastSeg = pathName.split("/").filter(Boolean).pop() || "";
        if (lastSeg && /\.[a-zA-Z0-9]+$/.test(lastSeg)) return lastSeg;
    } catch {
        // ignore
    }

    const extByMime: Record<string, string> = {
        "image/png": "png",
        "image/jpeg": "jpg",
        "image/jpg": "jpg",
        "image/webp": "webp",
        "image/gif": "gif",
    };
    const ext = extByMime[mimeType.toLowerCase()] || "png";
    return `course-cover.${ext}`;
}

function inferImageExtension(mimeType: string): string {
    const normalized = mimeType.toLowerCase();
    if (normalized.includes("jpeg") || normalized.includes("jpg")) return "jpg";
    if (normalized.includes("webp")) return "webp";
    if (normalized.includes("gif")) return "gif";
    return "png";
}

function sanitizeFileBaseName(value: string): string {
    const text = String(value || "")
        .trim()
        .replace(/[\\/:*?"<>|]/g, "-")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");
    return text || "digital-human-avatar";
}

/** 为训练阶段生成背景图 */
export async function generateBackgroundImage(
    params: {
        trainName: string;
        trainDescription: string;
        stageName: string;
        stageDescription: string;
        backgroundStylePrompt?: string;
        arkApiKey?: string;
        llmApiUrl?: string;
        imageModel?: string;
        imageProviderPriority?: string | ImageProvider[];
        throwOnError?: boolean;
        allowServerFallback?: boolean;
    },
    credentials: PolymasCredentials
): Promise<BgImageResult | null> {
    const targetUrl = `${resolvePolymasApiBase(credentials, POLYMAS_AI_TOOLS_PATH)}/image/generate`;
    const preferredPrompt = buildBackgroundFallbackPrompt(params);
    const providerPriority = resolveImageProviderPriority(params.imageProviderPriority);

    const failures: string[] = [];
    let sawNonAuthFailure = false;
    for (const provider of providerPriority) {
        try {
            if (provider === "cloudapi") {
                const res = await fetchWithTimeout(targetUrl, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json; charset=utf-8",
                        Authorization: credentials.authorization,
                        Cookie: credentials.cookie,
                        "User-Agent":
                            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
                    },
                    body: JSON.stringify({
                        trainName: params.trainName,
                        trainDescription: params.trainDescription,
                        stageName: params.stageName,
                        stageDescription: params.backgroundStylePrompt
                            ? `${params.stageDescription}\n背景风格要求：${params.backgroundStylePrompt}`
                            : params.stageDescription,
                    }),
                }, IMAGE_GENERATE_TIMEOUT_MS);

                if (res.ok) {
                    const result = await res.json();
                    if (result.code === 200 || result.success === true) {
                        const data = result.data;
                        if (data?.fileId && data?.ossUrl) {
                            return { fileId: data.fileId, fileUrl: data.ossUrl };
                        }
                        console.log("[bg-image] cloudapi 成功但返回格式不可用:", JSON.stringify(data).substring(0, 300));
                        failures.push("cloudapi 返回格式不可用");
                        sawNonAuthFailure = true;
                    } else {
                        console.error("[bg-image] cloudapi 返回非成功:", JSON.stringify(result).substring(0, 300));
                        failures.push(`cloudapi 返回非成功（HTTP ${res.status}）`);
                        sawNonAuthFailure = true;
                    }
                } else {
                    console.error("[bg-image] cloudapi 请求失败:", res.status, res.statusText);
                    failures.push(`cloudapi 请求失败（HTTP ${res.status}）`);
                    sawNonAuthFailure = true;
                }
                continue;
            }

            const preferredGenerated = await generateImageViaArk(preferredPrompt, {
                apiKey: params.arkApiKey,
                allowServerFallback: params.allowServerFallback,
                endpoint: deriveImageEndpointFromLlmApiUrl(params.llmApiUrl),
                cookie: credentials.cookie,
                imageModel: params.imageModel,
                timeoutMs: OPENAI_COMPAT_IMAGE_TIMEOUT_MS,
                landscape: true,
                throwOnError: params.throwOnError,
            });

            if (preferredGenerated?.fileUrl) {
                const uploadedPreferred = await uploadCoverImageFromUrl(preferredGenerated.fileUrl, credentials);
                if (uploadedPreferred) {
                    return uploadedPreferred;
                }
                console.error("[bg-image] openai 生成成功但上传失败，继续下一个提供方");
                failures.push("图片已生成，但下载或上传到平台失败，请检查平台凭证和素材服务。");
            }
        } catch (err) {
            console.error(`[bg-image] ${provider} 请求异常，继续下一个提供方:`, err);
            if (err instanceof ImageAuthError) {
                failures.push(err.message);
            } else {
                sawNonAuthFailure = true;
                failures.push(isAbortError(err) ? `${provider} 生图请求超时` : err instanceof Error ? err.message : `${provider} 生图请求异常`);
            }
        }
    }
    if (params.throwOnError) {
        const message = failures.join("；") || "新背景生成失败，图片服务没有返回可用素材。";
        throw sawNonAuthFailure ? new Error(message) : new ImageAuthError(message);
    }
    return null;
}

/** 为训练任务生成课程封面图源（仅获取图片URL，不直接写入任务封面） */
export async function generateCourseCoverImageSource(
    params: {
        trainName: string;
        trainDescription: string;
        coverStylePrompt?: string;
        arkApiKey?: string;
        llmApiUrl?: string;
        imageModel?: string;
        imageProviderPriority?: string | ImageProvider[];
        throwOnError?: boolean;
        allowServerFallback?: boolean;
    },
    credentials: PolymasCredentials
): Promise<{ fileUrl: string; fileId?: string } | null> {
    const targetUrl = `${resolvePolymasApiBase(credentials, POLYMAS_AI_TOOLS_PATH)}/image/generate`;
    const preferredPrompt = buildCoverFallbackPrompt(params);
    const providerPriority = resolveImageProviderPriority(params.imageProviderPriority);

    const failures: string[] = [];
    let sawNonAuthFailure = false;
    for (const provider of providerPriority) {
        try {
            if (provider === "cloudapi") {
                const res = await fetchWithTimeout(targetUrl, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json; charset=utf-8",
                        Authorization: credentials.authorization,
                        Cookie: credentials.cookie,
                        "User-Agent":
                            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
                    },
                    body: JSON.stringify({
                        trainName: params.trainName,
                        trainDescription: params.trainDescription,
                        stageName: `${params.trainName} 课程封面`,
                        stageDescription: params.coverStylePrompt
                            ? `${params.trainDescription}\n封面风格要求：${params.coverStylePrompt}`
                            : params.trainDescription,
                    }),
                }, COVER_GENERATE_TIMEOUT_MS);

                if (res.ok) {
                    const result = await res.json();
                    if (result.code === 200 || result.success === true) {
                        const fileUrl = extractImageUrlFromData(result.data);
                        const fileId = result?.data?.fileId;
                        if (fileUrl) {
                            return {
                                fileUrl,
                                fileId: typeof fileId === "string" && fileId.trim() ? fileId : undefined,
                            };
                        }
                        console.error("[course-cover] cloudapi 返回成功但无可用URL:", JSON.stringify(result.data).substring(0, 300));
                        failures.push("cloudapi 返回成功但无可用URL");
                        sawNonAuthFailure = true;
                    } else {
                        console.error("[course-cover] cloudapi 返回非成功:", JSON.stringify(result).substring(0, 300));
                        failures.push(`cloudapi 返回非成功（HTTP ${res.status}）`);
                        sawNonAuthFailure = true;
                    }
                } else {
                    console.error("[course-cover] cloudapi 请求失败:", res.status, res.statusText);
                    failures.push(`cloudapi 请求失败（HTTP ${res.status}）`);
                    sawNonAuthFailure = true;
                }
                continue;
            }

            const preferredGenerated = await generateImageViaArk(preferredPrompt, {
                apiKey: params.arkApiKey,
                allowServerFallback: params.allowServerFallback,
                endpoint: deriveImageEndpointFromLlmApiUrl(params.llmApiUrl),
                cookie: credentials.cookie,
                imageModel: params.imageModel,
                timeoutMs: Math.max(COVER_GENERATE_TIMEOUT_MS, OPENAI_COMPAT_IMAGE_TIMEOUT_MS),
                landscape: true,
                throwOnError: params.throwOnError,
            });

            if (preferredGenerated?.fileUrl) {
                return preferredGenerated;
            }
        } catch (err) {
            console.error(`[course-cover] ${provider} 生成异常，继续下一个提供方:`, err);
            if (err instanceof ImageAuthError) {
                failures.push(err.message);
            } else {
                sawNonAuthFailure = true;
                failures.push(isAbortError(err) ? `${provider} 生图请求超时` : err instanceof Error ? err.message : `${provider} 生图请求异常`);
            }
        }
    }
    if (params.throwOnError) {
        const message = failures.join("；") || "新封面生成失败，图片服务没有返回可用素材。";
        throw sawNonAuthFailure ? new Error(message) : new ImageAuthError(message);
    }
    return null;
}

/** 将封面图URL下载后，通过平台上传接口上传，返回可用于 trainTaskCover 的 fileId/fileUrl */
export async function uploadCoverImageFromUrl(
    imageUrl: string,
    credentials: PolymasCredentials
): Promise<BgImageResult | null> {
    const downloadHeadersWithAuth: HeadersInit = {
        Authorization: credentials.authorization,
        Cookie: credentials.cookie,
        "User-Agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    };
    const downloadHeadersWithoutAuth: HeadersInit = {
        "User-Agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    };

    try {
        let hostname = "";
        try {
            hostname = new URL(imageUrl).hostname.toLowerCase();
        } catch {
            hostname = "";
        }

        const shouldUseAuthFirst =
            hostname.endsWith("polymas.com") ||
            hostname.includes("cloudapi");

        let imgRes = await fetchWithTimeout(imageUrl, {
            method: "GET",
            headers: shouldUseAuthFirst
                ? downloadHeadersWithAuth
                : downloadHeadersWithoutAuth,
        }, IMAGE_DOWNLOAD_TIMEOUT_MS);

        if (
            !imgRes.ok &&
            shouldUseAuthFirst &&
            [400, 401, 403].includes(imgRes.status)
        ) {
            imgRes = await fetchWithTimeout(imageUrl, {
                method: "GET",
                headers: downloadHeadersWithoutAuth,
            }, IMAGE_DOWNLOAD_TIMEOUT_MS);
        }

        if (!imgRes.ok) {
            console.error("[course-cover] 下载图片失败:", imgRes.status, imgRes.statusText);
            return null;
        }

        const mimeType = imgRes.headers.get("content-type") || "image/png";
        const arrayBuffer = await imgRes.arrayBuffer();
        const fileSize = arrayBuffer.byteLength;
        if (!fileSize) {
            console.error("[course-cover] 下载图片为空");
            return null;
        }

        const fileName = inferImageFileName(imageUrl, mimeType);
        const identifyCode = crypto.randomUUID();

        const formData = new FormData();
        formData.append("identifyCode", identifyCode);
        formData.append("name", fileName);
        formData.append("chunk", "0");
        formData.append("chunks", "1");
        formData.append("size", String(fileSize));
        formData.append("file", new Blob([arrayBuffer], { type: mimeType }), fileName);

        const uploadRes = await fetchWithTimeout(`${resolvePolymasApiBase(credentials, POLYMAS_RESOURCE_PATH)}/file/upload`, {
            method: "POST",
            headers: {
                Authorization: credentials.authorization,
                Cookie: credentials.cookie,
                "User-Agent":
                    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
            },
            body: formData,
        }, IMAGE_UPLOAD_TIMEOUT_MS);

        if (!uploadRes.ok) {
            console.error("[course-cover] 上传失败:", uploadRes.status, uploadRes.statusText);
            return null;
        }

        const uploadJson = await uploadRes.json();
        if (!(uploadJson.code === 200 || uploadJson.success === true)) {
            console.error("[course-cover] 上传接口返回失败:", JSON.stringify(uploadJson).substring(0, 300));
            return null;
        }

        const data = uploadJson.data || {};
        const fileId = data.fileId;
        const fileUrl = data.ossUrl || data.fileUrl;
        if (!fileId || !fileUrl) {
            console.error("[course-cover] 上传成功但缺少 fileId/fileUrl:", JSON.stringify(uploadJson).substring(0, 300));
            return null;
        }

        return { fileId, fileUrl };
    } catch (err) {
        console.error("[course-cover] 上传异常:", err);
        return null;
    }
}

export interface OwnerAvatar {
    nid?: string;
    name?: string | null;
    avatar?: string;
    avatarDynamic?: string;
    recordUrl?: string;
    recordDynamicUrl?: string;
    scope?: string;
    type?: number | string;
    createTime?: string;
    libraryFolderId?: string | null;
    bizId?: string | null;
}

export interface DigitalHumanAvatarResult {
    avatarNid: string;
    avatarUrl: string;
    fileId?: string;
    fileName?: string;
}

async function generateDigitalHumanAvatarImageSource(
    params: {
        trainName: string;
        trainDescription: string;
        trainerName: string;
        stageName: string;
        stageDescription: string;
        avatarGender?: DigitalHumanGender;
        avatarAgeGroup?: DigitalHumanAgeGroup;
        avatarStylePrompt?: string;
        arkApiKey?: string;
        llmApiUrl?: string;
        imageModel?: string;
        imageProviderPriority?: string | ImageProvider[];
        allowServerFallback?: boolean;
    },
    credentials: PolymasCredentials
): Promise<{ fileUrl: string; fileId?: string } | null> {
    const prompt = buildDigitalHumanAvatarPrompt(params);

    const generated = await generateImageViaArk(prompt, {
        apiKey: params.arkApiKey,
        allowServerFallback: params.allowServerFallback,
        endpoint: deriveImageEndpointFromLlmApiUrl(params.llmApiUrl),
        cookie: credentials.cookie,
        imageModel: params.imageModel,
        imageSize: DEFAULT_AVATAR_IMAGE_SIZE,
        watermark: false,
        timeoutMs: Math.max(COVER_GENERATE_TIMEOUT_MS, OPENAI_COMPAT_IMAGE_TIMEOUT_MS),
    });

    if (generated?.fileUrl) {
        return generated;
    }

    console.error("[digital-avatar] OpenAI 兼容接口未返回可用头像图片");
    return null;
}

async function uploadDigitalHumanAvatarImageFromUrl(
    imageUrl: string,
    trainerName: string,
    credentials: PolymasCredentials
): Promise<{ fileId: string; fileUrl: string; fileName?: string } | null> {
    const downloadHeadersWithAuth: HeadersInit = {
        Authorization: credentials.authorization,
        Cookie: credentials.cookie,
        "User-Agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    };
    const downloadHeadersWithoutAuth: HeadersInit = {
        "User-Agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    };

    try {
        let hostname = "";
        try {
            hostname = new URL(imageUrl).hostname.toLowerCase();
        } catch {
            hostname = "";
        }

        const shouldUseAuthFirst =
            hostname.endsWith("polymas.com") ||
            hostname.includes("cloudapi");

        let imgRes = await fetchWithTimeout(imageUrl, {
            method: "GET",
            headers: shouldUseAuthFirst
                ? downloadHeadersWithAuth
                : downloadHeadersWithoutAuth,
        }, IMAGE_DOWNLOAD_TIMEOUT_MS);

        if (
            !imgRes.ok &&
            shouldUseAuthFirst &&
            [400, 401, 403].includes(imgRes.status)
        ) {
            imgRes = await fetchWithTimeout(imageUrl, {
                method: "GET",
                headers: downloadHeadersWithoutAuth,
            }, IMAGE_DOWNLOAD_TIMEOUT_MS);
        }

        if (!imgRes.ok) {
            console.error("[digital-avatar] 下载头像失败:", imgRes.status, imgRes.statusText);
            return null;
        }

        const mimeType = imgRes.headers.get("content-type") || "image/png";
        const arrayBuffer = await imgRes.arrayBuffer();
        const fileSize = arrayBuffer.byteLength;
        if (!fileSize) {
            console.error("[digital-avatar] 下载头像为空");
            return null;
        }

        const fileName = `${sanitizeFileBaseName(trainerName)}-avatar.${inferImageExtension(mimeType)}`;
        const formData = new FormData();
        formData.append("file", new Blob([arrayBuffer], { type: mimeType }), fileName);
        formData.append("showName", fileName);
        formData.append("identifyCode", crypto.randomUUID());
        formData.append("size", String(fileSize));

        const uploadRes = await fetchWithTimeout(
            `${resolvePolymasApiBase(credentials, POLYMAS_RESOURCE_PATH)}/file/upload?folderId=recent&hidden=false&syncLibrary=true`,
            {
                method: "POST",
                headers: {
                    Authorization: credentials.authorization,
                    Cookie: credentials.cookie,
                    "User-Agent":
                        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
                },
                body: formData,
            },
            IMAGE_UPLOAD_TIMEOUT_MS
        );

        if (!uploadRes.ok) {
            console.error("[digital-avatar] 上传头像失败:", uploadRes.status, uploadRes.statusText);
            return null;
        }

        const uploadJson = await uploadRes.json();
        if (!(uploadJson.code === 200 || uploadJson.success === true)) {
            console.error("[digital-avatar] 上传头像接口返回失败:", JSON.stringify(uploadJson).substring(0, 300));
            return null;
        }

        const data = uploadJson.data || {};
        const fileId = data.fileId;
        const fileUrl = data.ossUrl || data.fileUrl;
        if (!fileId || !fileUrl) {
            console.error("[digital-avatar] 上传头像成功但缺少 fileId/fileUrl:", JSON.stringify(uploadJson).substring(0, 300));
            return null;
        }

        return { fileId, fileUrl, fileName: data.fileName || fileName };
    } catch (err) {
        console.error("[digital-avatar] 上传头像异常:", err);
        return null;
    }
}

export async function listOwnerAvatars(
    params: {
        courseId: string;
        libraryFolderId?: string;
        userNid?: string;
        type?: "NORMAL" | string;
        sort?: number;
    },
    credentials: PolymasCredentials
): Promise<OwnerAvatar[]> {
    const userNid = await resolvePolymasUserNid(credentials, params.userNid);
    const result = await directRequestTo<OwnerAvatar[]>(
        resolvePolymasApiBase(credentials, POLYMAS_AI_PROFILE_PATH),
        "ai_avatar/getOwnerAvatar",
        {
            userNid,
            courseId: params.courseId,
            libraryFolderId: params.libraryFolderId || "",
            sort: params.sort ?? 2,
            type: params.type || "NORMAL",
        },
        credentials
    );

    if (!result.success) {
        console.error("[listOwnerAvatars] 查询账号头像列表失败:", result.error);
        return [];
    }

    return Array.isArray(result.data) ? result.data : [];
}

async function saveAndSyncDigitalHumanAvatar(
    params: {
        avatarUrl: string;
        baseAvatarNid?: string;
        userNid?: string;
        appCode?: string;
    },
    credentials: PolymasCredentials
): Promise<string | null> {
    const userNid = await resolvePolymasUserNid(credentials, params.userNid);
    const result = await directRequestTo<{ avatarNid?: string }>(
        resolvePolymasApiBase(credentials, POLYMAS_AI_PROFILE_PATH),
        "ai_avatar/saveAndSyncResource",
        {
            userNid,
            appCode: params.appCode ?? "",
            avatarDynamicUrl: params.avatarUrl,
            avatarNid: params.baseAvatarNid || DEFAULT_AVATAR_NID,
            avatarUrl: params.avatarUrl,
            sync: false,
        },
        credentials
    );

    const avatarNid = result.data?.avatarNid;
    if (!result.success || !avatarNid) {
        console.error("[saveAndSyncDigitalHumanAvatar] 保存数字人头像失败:", result.error || "缺少 avatarNid");
        return null;
    }

    return avatarNid;
}

export async function generateAndSyncDigitalHumanAvatar(
    params: {
        trainName: string;
        trainDescription: string;
        trainerName: string;
        stageName: string;
        stageDescription: string;
        avatarGender?: DigitalHumanGender;
        avatarAgeGroup?: DigitalHumanAgeGroup;
        courseId?: string;
        libraryFolderId?: string;
        baseAvatarNid?: string;
        avatarStylePrompt?: string;
        arkApiKey?: string;
        llmApiUrl?: string;
        imageModel?: string;
        imageProviderPriority?: string | ImageProvider[];
        userNid?: string;
        allowServerFallback?: boolean;
    },
    credentials: PolymasCredentials
): Promise<DigitalHumanAvatarResult | null> {
    const generated = await generateDigitalHumanAvatarImageSource(params, credentials);
    if (!generated?.fileUrl) return null;

    const uploaded = await uploadDigitalHumanAvatarImageFromUrl(
        generated.fileUrl,
        params.trainerName,
        credentials
    );
    if (!uploaded?.fileUrl) return null;

    const avatarNid = await saveAndSyncDigitalHumanAvatar(
        {
            avatarUrl: uploaded.fileUrl,
            baseAvatarNid: params.baseAvatarNid,
            userNid: params.userNid,
        },
        credentials
    );
    if (!avatarNid) return null;

    if (params.courseId) {
        const avatars = await listOwnerAvatars(
            {
                courseId: params.courseId,
                libraryFolderId: params.libraryFolderId,
                userNid: params.userNid,
            },
            credentials
        );
        const matched = avatars.find((item) => item.nid === avatarNid || item.avatar === uploaded.fileUrl);
        if (!matched) {
            console.warn("[digital-avatar] 已保存头像，但 getOwnerAvatar 暂未返回匹配项:", avatarNid);
        }
    }

    return {
        avatarNid,
        avatarUrl: uploaded.fileUrl,
        fileId: uploaded.fileId,
        fileName: uploaded.fileName,
    };
}

// ─── 查询接口 ────────────────────────────────────────────────────────

/** 查询现有脚本节点 */
export async function queryScriptSteps(
    trainTaskId: string,
    credentials: PolymasCredentials
): Promise<PolymasScriptStep[]> {
    const result = await directRequest<PolymasScriptStep[]>(
        "queryScriptStepList",
        { trainTaskId, trainSubType: credentials.trainSubType || "ability" },
        credentials
    );
    return result.success ? (result.data || []) : [];
}

/** 查询现有连线 */
export async function queryScriptFlows(
    trainTaskId: string,
    credentials: PolymasCredentials
): Promise<PolymasScriptFlow[]> {
    const result = await directRequest<PolymasScriptFlow[]>(
        "queryScriptStepFlowList",
        { trainTaskId },
        credentials
    );
    return result.success ? (result.data || []) : [];
}

export interface TrainingTaskConfiguration {
    trainTaskName?: string;
    description?: string;
    trainTaskCover?: BgImageResult | null;
    raw?: unknown;
}

function parseMaybeJsonObject(value: unknown): Record<string, unknown> | null {
    if (!value) return null;
    if (typeof value === "object") return value as Record<string, unknown>;
    if (typeof value !== "string") return null;
    const text = value.trim();
    if (!text.startsWith("{")) return null;
    try {
        const parsed = JSON.parse(text);
        return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
    } catch {
        return null;
    }
}

function readFirstTextField(source: Record<string, unknown>, keys: string[]): string {
    for (const key of keys) {
        const value = source[key];
        if (typeof value === "string" && value.trim()) {
            return value.trim();
        }
    }
    return "";
}

function extractTrainingTaskConfiguration(data: unknown): TrainingTaskConfiguration | null {
    const root = Array.isArray(data) ? data[0] : data;
    if (!root || typeof root !== "object") return null;

    const rootObject = root as Record<string, unknown>;
    const candidates: Record<string, unknown>[] = [rootObject];
    for (const key of ["trainTaskDTO", "trainTask", "configuration", "detail", "baseInfo", "extConfig"]) {
        const parsed = parseMaybeJsonObject(rootObject[key]);
        if (parsed) candidates.push(parsed);
    }

    let trainTaskName = "";
    let description = "";
    let trainTaskCover: BgImageResult | null = null;
    for (const candidate of candidates) {
        trainTaskName ||= readFirstTextField(candidate, ["trainTaskName", "name", "title", "taskName"]);
        description ||= readFirstTextField(candidate, ["description", "trainDescription", "desc", "taskDescription"]);
        if (!trainTaskCover && candidate.trainTaskCover && typeof candidate.trainTaskCover === "object") {
            trainTaskCover = candidate.trainTaskCover as BgImageResult;
        }
    }

    if (!trainTaskName && !description && !trainTaskCover) return null;
    return {
        trainTaskName,
        description,
        trainTaskCover,
        raw: candidates.find(candidate => candidate.extConfig && candidate.trainTaskName) || rootObject,
    };
}

/** 查询智慧树系统当前能力训练基础配置，用于只读名称/描述等上下文 */
export async function queryTrainingTaskConfiguration(
    params: {
        trainTaskId: string;
        courseId?: string;
    },
    credentials: PolymasCredentials
): Promise<TrainingTaskConfiguration | null> {
    const payload: Record<string, unknown> = {
        trainTaskId: params.trainTaskId,
        trainSubType: credentials.trainSubType || "ability",
    };
    if (params.courseId) payload.courseId = params.courseId;

    const endpointCandidates = [
        "queryConfiguration",
        "getConfiguration",
        "queryTrainTaskConfiguration",
        "queryTrainTaskDetail",
    ];

    for (const endpoint of endpointCandidates) {
        const result = await directRequest<unknown>(endpoint, payload, credentials);
        if (!result.success) continue;
        const extracted = extractTrainingTaskConfiguration(result.data);
        if (extracted) return extracted;
    }

    console.warn("[queryTrainingTaskConfiguration] 未能读取当前训练任务基础配置，将使用调用方兜底上下文。");
    return null;
}

// ─── 创建接口 ────────────────────────────────────────────────────────

/** 生成 nanoid 风格的随机 ID（21位） */
function generateId(size = 21): string {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
    let id = "";
    const bytes = new Uint8Array(size);
    crypto.getRandomValues(bytes);
    for (let i = 0; i < size; i++) {
        id += chars[bytes[i] % chars.length];
    }
    return id;
}

/** 创建脚本节点 */
export async function createScriptStep(
    trainTaskId: string,
    stepData: ScriptStepMutationData,
    position: { x: number; y: number },
    credentials: PolymasCredentials
): Promise<string | null> {
    const stepId = generateId();

    const result = await directRequest(
        "createScriptStep",
        {
            trainTaskId,
            stepId,
            stepDetailDTO: {
                nodeType: "SCRIPT_NODE",
                ...(credentials.trainSubType === "oral" ? { stepExtProperty: { ...stepData.stepExtProperty, keyVocabularies: stepData.stepExtProperty?.keyVocabularies || [] } } : {}),
                stepName: stepData.stepName,
                description: stepData.description,
                prologue: stepData.prologue,
                modelId: stepData.modelId || DEFAULT_SCRIPT_MODEL_ID,
                llmPrompt: stepData.llmPrompt,
                trainerName: stepData.trainerName,
                interactiveRounds: stepData.interactiveRounds,
                scriptStepCover: stepData.scriptStepCover || {},
                backgroundTheme: stepData.backgroundTheme || null,
                whiteBoardSwitch: 0,
                agentId: stepData.agentId || DEFAULT_AGENT_ID,
                avatarNid: stepData.injectDigitalHuman === false ? "" : (stepData.avatarNid || DEFAULT_AVATAR_NID),
                videoSwitch: 0,
                scriptStepResourceList: [],
                knowledgeBaseSwitch: 1,
                searchEngineSwitch: 1,
                historyRecordNum: -1,
                trainSubType: credentials.trainSubType || "ability",
                agentVoiceId: stepData.agentVoiceId || DEFAULT_AGENT_VOICE_ID,
                customDigitalHuman: stepData.injectDigitalHuman === false ? null : (stepData.customDigitalHuman || null),
            },
            positionDTO: position,
        },
        credentials
    );

    if (!result.success) {
        console.error("[createScriptStep] 创建节点失败:", result.error);
        console.error("[createScriptStep] stepName:", stepData.stepName, "| trainTaskId:", trainTaskId);
    }
    return result.success ? stepId : null;
}

/** 查询当前课程/资源库已配置过的自定义数字人 */
export async function listOwnerDigitalHumans(
    params: {
        courseId: string;
        libraryFolderId?: string;
        userNid?: string;
        type?: "NORMAL" | string;
        sort?: number;
    },
    credentials: PolymasCredentials
): Promise<OwnerDigitalHuman[]> {
    const userNid = await resolvePolymasUserNid(credentials, params.userNid);
    const result = await directRequestTo<OwnerDigitalHuman[]>(
        resolvePolymasApiBase(credentials, POLYMAS_AI_PROFILE_PATH),
        "digital_human/owner/list",
        {
            userNid,
            courseId: params.courseId,
            libraryFolderId: params.libraryFolderId || "",
            sort: params.sort ?? 2,
            type: params.type || "NORMAL",
        },
        credentials
    );

    if (!result.success) {
        console.error("[listOwnerDigitalHumans] 查询数字人列表失败:", result.error);
        return [];
    }

    return Array.isArray(result.data) ? result.data : [];
}

/** 查询当前账号可配置音色，优先用于数字人创建和入场音色配置 */
export async function listOwnerVoiceTrainings(
    params: {
        voiceTemplateType?: string;
    },
    credentials: PolymasCredentials
): Promise<OwnerVoiceTraining[]> {
    const result = await directRequestTo<OwnerVoiceTraining[]>(
        resolvePolymasApiBase(credentials, POLYMAS_AI_PROFILE_PATH),
        "ai_voice_training/list",
        {
            voiceTemplateType: params.voiceTemplateType || "ONLINE_DOUBAO",
        },
        credentials
    );

    if (!result.success) {
        console.error("[listOwnerVoiceTrainings] 查询可配置音色列表失败:", result.error);
        return [];
    }

    return Array.isArray(result.data) ? result.data : [];
}

/** 创建/同步自定义数字人资源，返回 customNid */
export async function createCustomDigitalHuman(
    params: {
        digitalHumanName: string;
        voiceNid: string;
        avatarNid: string;
        userNid?: string;
        appCode?: string;
        type?: "NORMAL" | string;
    },
    credentials: PolymasCredentials
): Promise<string | null> {
    const userNid = await resolvePolymasUserNid(credentials, params.userNid);
    const result = await directRequestTo<{ customNid?: string }>(
        resolvePolymasApiBase(credentials, POLYMAS_AI_PROFILE_PATH),
        "digital_human/custom/addAndSyncResource",
        {
            userNid,
            appCode: params.appCode ?? "",
            type: params.type || "NORMAL",
            voiceNid: params.voiceNid || DEFAULT_AGENT_ID,
            avatarNid: params.avatarNid || DEFAULT_AVATAR_NID,
            digitalHumanName: params.digitalHumanName || "训练引导员",
        },
        credentials
    );

    const customNid = result.data?.customNid;
    if (!result.success || !customNid) {
        console.error("[createCustomDigitalHuman] 创建数字人失败:", result.error || "缺少 customNid");
        return null;
    }

    console.log("[createCustomDigitalHuman] 创建数字人成功:", customNid);
    return customNid;
}

/** 更新脚本节点（用于注入背景图等字段） */
export async function editScriptStep(
    trainTaskId: string,
    stepId: string,
    stepData: ScriptStepMutationData,
    courseId: string,
    libraryFolderId: string,
    position: { x: number; y: number },
    credentials: PolymasCredentials
): Promise<boolean> {
    const result = await directRequest(
        "editScriptStep",
        {
            trainTaskId,
            stepId,
            courseId,
            libraryFolderId,
            stepDetailDTO: buildScriptStepDetailDTO(stepData, credentials.trainSubType),
            positionDTO: position,
        },
        credentials
    );

    if (!result.success) {
        console.error("[editScriptStep] 更新节点失败:", result.error);
    } else {
        console.log("[editScriptStep] 更新节点成功: stepId=", stepId, "backgroundTheme=", stepData.backgroundTheme);
    }
    return result.success;
}

/** 用平台返回的原始 stepDetailDTO 更新节点，适合只改开场白这类单字段补丁 */
export async function editScriptStepDetailDTO(
    trainTaskId: string,
    stepId: string,
    stepDetailDTO: Record<string, unknown>,
    courseId: string,
    libraryFolderId: string,
    position: { x: number; y: number },
    credentials: PolymasCredentials
): Promise<boolean> {
    const result = await directRequest(
        "editScriptStep",
        {
            trainTaskId,
            stepId,
            courseId,
            libraryFolderId,
            stepDetailDTO,
            positionDTO: position,
        },
        credentials
    );

    if (!result.success) {
        console.error("[editScriptStepDetailDTO] 更新节点失败:", result.error);
    } else {
        console.log("[editScriptStepDetailDTO] 更新节点成功: stepId=", stepId);
    }
    return result.success;
}

/** Edit an existing flow in place; preserve its ID, topology and full raw payload. */
export async function editScriptFlowDTO(
    trainTaskId: string,
    flow: Record<string, unknown>,
    credentials: PolymasCredentials
): Promise<boolean> {
    if (!flow.flowId || flow.trainTaskId !== trainTaskId) throw new Error('连线目标不一致');
    const result = await directRequest('editScriptStepFlow', { ...flow, trainTaskId }, credentials);
    return result.success;
}

/** 创建连线 */
export async function createScriptFlow(
    trainTaskId: string,
    startId: string,
    endId: string,
    conditionText: string,
    transitionPrompt: string,
    credentials: PolymasCredentials,
    options?: { isDefault?: boolean | number }
): Promise<boolean> {
    const flowId = generateId();
    const isDefault = options?.isDefault === undefined
        ? 1
        : options.isDefault
            ? 1
            : 0;

    const result = await directRequest(
        "createScriptStepFlow",
        {
            trainTaskId,
            flowId,
            scriptStepStartId: startId,
            scriptStepStartHandle: `${startId}-source-bottom`,
            scriptStepEndId: endId,
            scriptStepEndHandle: `${endId}-target-top`,
            flowSettingType: "quick",
            flowCondition: conditionText,
            flowConfiguration: {
                relation: "and",
                conditions: [
                    {
                        text: "条件组1",
                        relation: "and",
                        conditions: [{ text: conditionText }],
                    },
                ],
            },
            transitionPrompt: transitionPrompt,
            transitionHistoryNum: -1,
            transitionSwitch: 0,
            isDefault,
            isError: false,
        },
        credentials
    );

    return result.success;
}

// ─── 删除接口 ────────────────────────────────────────────────────────

/** 删除连线 */
export async function deleteScriptFlow(
    trainTaskId: string,
    flowId: string,
    credentials: PolymasCredentials
): Promise<boolean> {
    const result = await directRequest(
        "delScriptStepFlow",
        { trainTaskId, flowId },
        credentials
    );
    return result.success;
}

/** 删除节点 */
export async function deleteScriptStep(
    trainTaskId: string,
    stepId: string,
    credentials: PolymasCredentials
): Promise<boolean> {
    const result = await directRequest(
        "delScriptStep",
        { trainTaskId, stepId },
        credentials
    );
    return result.success;
}

// ─── 评分项接口 ─────────────────────────────────────────────────────

/** 创建评分项 */
export async function createScoreItem(
    trainTaskId: string,
    item: {
        itemName: string;
        score: number;
        description: string;
        requireDetail: string;
    },
    credentials: PolymasCredentials
): Promise<{ itemId: string | null; error?: string }> {
    const result = await directRequest<{ itemId: string }>(
        "createScoreItem",
        {
            trainTaskId,
            itemName: item.itemName,
            score: item.score,
            description: item.description,
            requireDetail: item.requireDetail,
        },
        credentials
    );
    if (result.success) {
        return { itemId: result.data?.itemId || "ok" };
    }
    console.error(`[createScoreItem] 失败 - ${item.itemName}:`, result.error);
    return { itemId: null, error: result.error };
}

// ─── 基础配置接口 ───────────────────────────────────────────────────

/** 修改训练任务基础配置（任务名称、描述等） */
export async function editConfiguration(
    params: {
        trainTaskId: string;
        courseId: string;
        trainTaskName: string;
        description: string;
        trainTaskCover?: BgImageResult | null;
        entranceVoiceNid?: string;
        entranceVoiceType?: string;
        entranceVoiceSpeed?: number;
    },
    credentials: PolymasCredentials
): Promise<boolean> {
    if (!params.trainTaskCover?.fileId) {
        console.error("[editConfiguration] 缺少 trainTaskCover.fileId，平台接口会报错，已跳过基础配置更新。", {
            trainTaskId: params.trainTaskId,
            trainTaskName: params.trainTaskName,
        });
        return false;
    }

    let oralConfiguration: Record<string, unknown> | null = null;
    if (credentials.trainSubType === "oral") {
        const current = await queryTrainingTaskConfiguration(params, credentials);
        oralConfiguration = parseMaybeJsonObject(current?.raw);
        if (!oralConfiguration || oralConfiguration.trainSubType !== "oral" || !parseMaybeJsonObject(oralConfiguration.extConfig)) {
            throw new Error("无法读取口语训练原有配置，已停止写入以保留语言、难度和口语评价设置。");
        }
    }

    const payload: Record<string, unknown> = {
        trainTaskId: params.trainTaskId,
        trainTaskName: params.trainTaskName,
        description: params.description,
        trainType: "all",
        trainTime: -1,
        trainSubType: credentials.trainSubType || "ability",
        entranceVoiceNid: params.entranceVoiceNid || DEFAULT_AGENT_ID,
        entranceVoiceType: params.entranceVoiceType || DEFAULT_AGENT_VOICE_ID,
        entranceVoiceSpeed: params.entranceVoiceSpeed ?? 0,
        extConfig: {
            trainSubType: credentials.trainSubType || "ability",
            trainTaskName: params.trainTaskName,
            description: params.description,
            dialogueLanguage: null,
        },
        voiceUrl: null,
        instanceNid: null,
        version: null,
        communicateMethod: null,
    };

    if (oralConfiguration) {
        Object.assign(payload, oralConfiguration, {
            trainTaskId: params.trainTaskId,
            trainTaskName: params.trainTaskName,
            description: params.description,
            trainSubType: "oral",
            extConfig: { ...parseMaybeJsonObject(oralConfiguration.extConfig), trainSubType: "oral" },
        });
    }
    payload.courseId = params.courseId;
    payload.trainTaskCover = params.trainTaskCover;

    const result = await directRequest(
        "editConfiguration",
        payload,
        credentials
    );
    if (!result.success) {
        console.error("[editConfiguration] 更新基础配置失败:", result.error, {
            trainTaskId: params.trainTaskId,
            trainTaskName: params.trainTaskName,
            descriptionLength: params.description.length,
            hasCover: !!params.trainTaskCover?.fileId,
        });
    }
    return result.success;
}

/** 只更新训练任务封面图，不改任务名称、描述等基础信息 */
export async function editConfigurationCoverOnly(
    params: {
        trainTaskId: string;
        courseId: string;
        trainTaskCover: BgImageResult;
    },
    credentials: PolymasCredentials
): Promise<boolean> {
    if (!params.trainTaskCover?.fileId) {
        return false;
    }

    const result = await directRequest(
        "editConfiguration",
        {
            trainTaskId: params.trainTaskId,
            courseId: params.courseId,
            trainSubType: credentials.trainSubType || "ability",
            trainTaskCover: params.trainTaskCover,
        },
        credentials
    );
    return result.success;
}

// ─── URL 解析 ────────────────────────────────────────────────────────

/**
 * 从智慧树平台 URL 中提取 courseId(businessId) 和 trainTaskId。
 *
 * 示例 URL:
 * https://hike-teaching-center.polymas.com/tch-hike/agent-course-full/4Axeg96mLnfj0vwenXaQ/ability-training/create?libraryId=bIFFzOAAoX&businessType=course&businessId=4Axeg96mLnfj0vwenXaQ&trainTaskId=4Axeg4PK85S4v5M17aQV
 */
export function parsePolymasUrl(urlStr: string): {
    courseId: string;
    trainTaskId: string;
    libraryFolderId: string;
    /** 学校定制化平台 origin（非官方域名时返回，如 https://aic.sysu.edu.cn） */
    apiOrigin?: string;
} | null {
    try {
        // 支持用户只粘贴了查询参数或完整 URL
        const trimmedUrl = urlStr.trim();
        const isFullUrl = /^https?:\/\//i.test(trimmedUrl);
        const url = new URL(
            isFullUrl ? trimmedUrl : `https://example.com?${urlStr}`
        );
        const trainTaskId =
            url.searchParams.get("trainTaskId") || "";
        let courseId =
            url.searchParams.get("businessId") ||
            url.searchParams.get("courseId") ||
            "";
        // 从 URL 路径提取 courseId：/agent-course-full/{courseId}/
        if (!courseId) {
            const pathMatch = url.pathname.match(/\/agent-course-full\/([^/]+)/);
            if (pathMatch) courseId = pathMatch[1];
        }
        const libraryFolderId =
            url.searchParams.get("libraryId") ||
            url.searchParams.get("libraryFolderId") ||
            "";

        // 学校定制化平台：完整 URL 且非 polymas 官方域名时记录 origin，
        // 后续 resolveCloudapiRoot 会按 {origin}/cloud 推导 API 根地址
        const apiOrigin =
            isFullUrl && !/(^|\.)polymas\.com$/i.test(url.hostname)
                ? url.origin
                : undefined;

        if (!trainTaskId) return null;
        return { courseId, trainTaskId, libraryFolderId, apiOrigin };
    } catch {
        return null;
    }
}

// ─── 辅助函数 ────────────────────────────────────────────────────────

/** 从节点列表中提取 START/END 节点 ID */
export function extractStartEndIds(steps: PolymasScriptStep[]): {
    startId: string | null;
    endId: string | null;
} {
    let startId: string | null = null;
    let endId: string | null = null;

    for (const step of steps) {
        const nodeType = step.stepDetailDTO?.nodeType;
        if (nodeType === "SCRIPT_START") startId = step.stepId;
        else if (nodeType === "SCRIPT_END") endId = step.stepId;
    }

    return { startId, endId };
}

/** 获取非 START/END 的脚本节点 */
export function getScriptNodes(steps: PolymasScriptStep[]): PolymasScriptStep[] {
    return steps.filter(
        (s) =>
            s.stepDetailDTO?.nodeType !== "SCRIPT_START" &&
            s.stepDetailDTO?.nodeType !== "SCRIPT_END"
    );
}
