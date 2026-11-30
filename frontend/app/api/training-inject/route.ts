/**
 * POST /api/training-inject
 * 训练配置注入 - SSE 流式进度 API
 */

import { NextRequest } from "next/server";
import { resolveImagePreservation } from "@/lib/training-injector/image-preservation";
import { resolveRubricFastPath } from "@/lib/training-injector/rubric-structured.mjs";
import { imagePreparationScope, prepareImages, type ImagePreparationJob } from "@/lib/training-injector/image-preparation";
import { parseTrainingScript, parseRubricMarkdown, parseTaskConfig, parseTrainingScriptFlowConfig } from "@/lib/training-injector/parser";
import { extractScriptConfig, extractRubricConfig, LLMSettings } from "@/lib/training-injector/llm-extractor";
import {
    queryScriptSteps,
    queryScriptFlows,
    extractStartEndIds,
    getScriptNodes,
    deleteScriptStep,
    deleteScriptFlow,
    createScriptStep,
    toPlatformVocabularies,
    createCustomDigitalHuman,
    listOwnerDigitalHumans,
    editScriptStep,
    editScriptStepDetailDTO,
    createScriptFlow,
    createScoreItem,
    editConfiguration,
    generateBackgroundImage,
    generateCourseCoverImageSource,
    generateAndSyncDigitalHumanAvatar,
    uploadCoverImageFromUrl,
    queryTrainingTaskConfiguration,
    parsePolymasUrl,
    listOwnerVoiceTrainings,
} from "@/lib/training-injector/api";
import { InjectProgressEvent, ParsedFlowConfig, PolymasCredentials, PolymasScriptStep } from "@/lib/training-injector/types";
import { canUseServerLlmFallback } from "@/lib/server-llm-fallback";
import { planStepLayout } from "@/lib/training-injector/layout";
import { resolveScriptFlowPlan } from "@/lib/training-injector/flow-plan";
import {
    getDigitalHumanGenderLabel,
    getDigitalHumanAgeGroupLabel,
    inferDigitalHumanRoleAgeGroup,
    inferVoiceCandidateAgeGroup,
    inferDigitalHumanGender,
    inferVoiceCandidateGender,
    isDigitalHumanAgeGroupCompatible,
    isDigitalHumanGenderCompatible,
    normalizeDigitalHumanAgeGroup,
    normalizeDigitalHumanGender,
    selectBestVoiceCandidate,
    toVoiceCandidate,
    toVoiceCandidates,
    type DigitalHumanAgeGroup,
    type DigitalHumanGender,
    type VoiceCandidate,
} from "@/lib/training-injector/voice-selection";

export const maxDuration = 300;
export const runtime = "nodejs";

function normalizeStageNameForAppend(value: unknown): string {
    return String(value || "")
        .trim()
        .replace(/^阶段\s*[\d一二三四五六七八九十]+[：:、.\-\s]*/u, "")
        .replace(/\s+/g, "")
        .toLowerCase();
}

function normalizeDigitalHumanNameForReuse(value: unknown): string {
    return String(value || "").trim().replace(/\s+/g, "");
}

type OwnerDigitalHumanItem = Awaited<ReturnType<typeof listOwnerDigitalHumans>>[number];

interface ResolvedDigitalHumanConfig {
    customNid: string;
    digitalHumanName: string;
    nameKey: string;
    avatarNid: string;
    voiceNid: string;
    agentVoiceId?: string;
    voiceName?: string;
    voiceGender: DigitalHumanGender;
    voiceAgeGroup: DigitalHumanAgeGroup;
    source: "existing" | "created";
}

function cleanDigitalHumanValue(value: unknown): string {
    return String(value || "").trim();
}

function cleanLooseTaskConfigValue(value: string): string {
    return String(value || "")
        .replace(/^[-*+•]\s*/, "")
        .replace(/^#{1,6}\s*/, "")
        .replace(/\*\*/g, "")
        .replace(/^["'“”`]+|["'“”`]+$/g, "")
        .trim();
}

function readLooseTaskConfigLineValue(line: string, labels: string[]): string | null {
    const normalized = cleanLooseTaskConfigValue(line);
    for (const label of labels) {
        const pattern = new RegExp(`^${label}\\s*[：:]\\s*(.+)$`);
        const match = normalized.match(pattern);
        if (match?.[1]) return cleanLooseTaskConfigValue(match[1]);
    }
    return null;
}

function extractLooseTaskConfig(markdown: string): { trainTaskName: string; description: string } | null {
    const lines = String(markdown || "").split("\n");
    const nameLabels = ["任务名称", "训练任务名称", "能力训练名称"];
    const descriptionLabels = ["任务描述", "任务目标", "训练任务描述", "能力训练描述", "实训目标"];
    const stopLabels = ["智能体角色", "目标受众", "训练阶段", "模块规划", "评价标准", "评分标准", "非线性跳转关系"];
    let trainTaskName = "";
    let description = "";
    let collectingDescription = false;

    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("```")) continue;

        const nameValue = readLooseTaskConfigLineValue(trimmed, nameLabels);
        if (nameValue !== null) {
            trainTaskName = nameValue;
            collectingDescription = false;
            continue;
        }

        const descriptionValue = readLooseTaskConfigLineValue(trimmed, descriptionLabels);
        if (descriptionValue !== null) {
            description = descriptionValue;
            collectingDescription = true;
            continue;
        }

        const cleaned = cleanLooseTaskConfigValue(trimmed);
        if (collectingDescription) {
            const isNewField = /^[\u4e00-\u9fa5A-Za-z0-9（）()\/\s_-]{1,30}\s*[：:]/.test(cleaned);
            const isStopLine = stopLabels.some((label) => cleaned.includes(label)) || /^#{2,6}\s*\S/.test(trimmed);
            if (isNewField || isStopLine) {
                collectingDescription = false;
                continue;
            }
            if (cleaned) {
                description = description ? `${description}\n${cleaned}` : cleaned;
            }
        }
    }

    if (!trainTaskName) {
        const titleMatch = String(markdown || "").match(/^#\s+(.+?)(?:\s*-\s*训练剧本配置)?\s*$/m);
        if (titleMatch?.[1]) {
            trainTaskName = cleanLooseTaskConfigValue(titleMatch[1]);
        }
    }

    return trainTaskName || description ? { trainTaskName, description } : null;
}

function buildDigitalHumanExactKey(nameKey: string, voiceNid: string, avatarNid: string): string {
    return `${nameKey}::${voiceNid}::${avatarNid}`;
}

function toResolvedDigitalHumanConfig(item: OwnerDigitalHumanItem): ResolvedDigitalHumanConfig | null {
    const customNid = cleanDigitalHumanValue(item.customNid || item.bizId);
    const digitalHumanName = cleanDigitalHumanValue(item.digitalHumanName);
    const nameKey = normalizeDigitalHumanNameForReuse(digitalHumanName);
    const avatarNid = cleanDigitalHumanValue(item.avatarNid);
    const voiceNid = cleanDigitalHumanValue(item.voiceNid);
    if (!customNid || !nameKey || !avatarNid || !voiceNid) return null;

    const agentVoiceId = cleanDigitalHumanValue(item.bigModelVoiceParam) || undefined;
    const voiceCandidate = toVoiceCandidate(item, "digital-human");

    return {
        customNid,
        digitalHumanName,
        nameKey,
        avatarNid,
        voiceNid,
        agentVoiceId,
        voiceName: cleanDigitalHumanValue(item.voiceName) || undefined,
        voiceGender: inferVoiceCandidateGender(voiceCandidate),
        voiceAgeGroup: inferVoiceCandidateAgeGroup(voiceCandidate),
        source: "existing",
    };
}

function findReusableDigitalHumanByName(
    configs: ResolvedDigitalHumanConfig[],
    nameKey: string,
    preferredGender: DigitalHumanGender = "unknown",
    preferredAgeGroup: DigitalHumanAgeGroup = "unknown",
): ResolvedDigitalHumanConfig | null {
    if (!nameKey) return null;
    const compatibleConfigs = configs.filter(
        (item) =>
            isDigitalHumanGenderCompatible(
                preferredGender,
                item.voiceGender,
            ) &&
            isDigitalHumanAgeGroupCompatible(
                preferredAgeGroup,
                item.voiceAgeGroup,
            )
    );
    const exactAgeAndGender = compatibleConfigs.filter(
        (item) =>
            (preferredGender === "unknown" ||
                item.voiceGender === preferredGender) &&
            (preferredAgeGroup === "unknown" ||
                item.voiceAgeGroup === preferredAgeGroup)
    );
    const prioritizedConfigs = exactAgeAndGender.length > 0
        ? exactAgeAndGender
        : compatibleConfigs;
    const exactMatch = prioritizedConfigs.find((item) => item.nameKey === nameKey);
    if (exactMatch) return exactMatch;

    if (nameKey.length < 2) return null;
    return prioritizedConfigs.find((item) => (
        item.nameKey.length >= 2 &&
        (item.nameKey.includes(nameKey) || nameKey.includes(item.nameKey))
    )) || null;
}

function describeDigitalHuman(config: ResolvedDigitalHumanConfig): string {
    const genderLabel = getDigitalHumanGenderLabel(config.voiceGender);
    const ageLabel = getDigitalHumanAgeGroupLabel(config.voiceAgeGroup);
    return config.voiceName
        ? `${config.digitalHumanName}（${genderLabel}，${ageLabel}，音色：${config.voiceName}）`
        : `${config.digitalHumanName}（${genderLabel}，${ageLabel}）`;
}

function getNodeX(step: PolymasScriptStep): number {
    const raw = step.positionDTO?.x;
    const value = Number(raw);
    return Number.isFinite(value) ? value : 0;
}

function getNodeY(step: PolymasScriptStep): number {
    const raw = step.positionDTO?.y;
    const value = Number(raw);
    return Number.isFinite(value) ? value : 300;
}

function findLastScriptNode(scriptNodes: PolymasScriptStep[]): PolymasScriptStep | null {
    if (scriptNodes.length === 0) return null;
    return [...scriptNodes].sort((a, b) => getNodeX(b) - getNodeX(a))[0] || null;
}

function isDefaultFlow(value: unknown): boolean {
    return value === 1 || value === true || String(value || "").trim() === "1";
}

export async function POST(request: NextRequest) {
    const encoder = new TextEncoder();

    const stream = new ReadableStream({
        async start(controller) {
            const send = (event: InjectProgressEvent) => {
                try {
                    controller.enqueue(
                        encoder.encode(`data: ${JSON.stringify(event)}\n\n`)
                    );
                } catch {
                    // 忽略已关闭的 stream
                }
            };

            try {
                const body = await request.json();
                const {
                    trainTaskId,
                    courseId,
                    libraryFolderId,
                    credentials,
                    llmSettings,
                    extractionMode = "hybrid",
                    coverStylePrompt,
                    backgroundStylePrompt,
                    imageModel,
                    imageProviderPriority,
                    injectCoverImage = true,
                    injectBackgroundImage = true,
                    deferBaseConfigurationUntilCoverReady = false,
                    injectDigitalHuman = true,
                    digitalHumanAvatarMode = "existing",
                    digitalHumanAvatarStylePrompt,
                    scriptMarkdown,
                    rubricMarkdown,
                    injectMode = "replace",
                } = body as {
                    trainTaskId: string;
                    courseId?: string;
                    libraryFolderId?: string;
                    credentials: PolymasCredentials;
                    llmSettings?: LLMSettings;
                    extractionMode?: "hybrid" | "llm" | "regex";
                    coverStylePrompt?: string;
                    backgroundStylePrompt?: string;
                    imageModel?: string;
                    imageProviderPriority?: string;
                    injectCoverImage?: boolean;
                    injectBackgroundImage?: boolean;
                    deferBaseConfigurationUntilCoverReady?: boolean;
                    injectDigitalHuman?: boolean;
                    digitalHumanAvatarMode?: "existing" | "ai";
                    digitalHumanAvatarStylePrompt?: string;
                    scriptMarkdown?: string;
                    rubricMarkdown?: string;
                    injectMode: "replace" | "append";
                };

                if (!trainTaskId || !credentials?.authorization || !credentials?.cookie) {
                    send({ type: "error", message: "缺少必要参数：trainTaskId 或平台凭证" });
                    controller.close();
                    return;
                }

                // 服务端兜底：如果前端传来的是完整 URL，在此解析出真正的 ID
                let finalTrainTaskId = trainTaskId;
                let finalCourseId = courseId || "";
                let finalLibraryFolderId = libraryFolderId || "";
                const allowServerFallback = await canUseServerLlmFallback(request);
                if (trainTaskId.includes("http") || trainTaskId.includes("?") || trainTaskId.length > 50) {
                    const parsed = parsePolymasUrl(trainTaskId);
                    if (parsed?.trainTaskId) {
                        finalTrainTaskId = parsed.trainTaskId;
                        finalCourseId = finalCourseId || parsed.courseId;
                        finalLibraryFolderId = finalLibraryFolderId || parsed.libraryFolderId;
                        // 学校定制化平台：从完整 URL 提取 origin，后续按 {origin}/cloud 推导 API 根
                        if (parsed.apiOrigin && !credentials.apiOrigin) {
                            credentials.apiOrigin = parsed.apiOrigin;
                        }
                        console.log("[inject-route] URL parsed -> trainTaskId:", finalTrainTaskId, "courseId:", finalCourseId, "apiOrigin:", credentials.apiOrigin || "(官方)");
                    }
                }

                console.log("[inject-route] trainTaskId:", finalTrainTaskId, "length:", finalTrainTaskId.length);
                console.log("[inject-route] Received llmSettings:", llmSettings ? { hasApiKey: !!llmSettings.apiKey, apiUrl: llmSettings.apiUrl, model: llmSettings.model } : "NONE");

                if (trainTaskId.includes("/language-training/") && credentials.trainSubType !== "oral") {
                    throw new Error("口语训练请使用「能力实训 → 口语训练」入口。");
                }
                if (credentials.trainSubType === "oral") {
                    const current = await queryTrainingTaskConfiguration({ trainTaskId: finalTrainTaskId, courseId: finalCourseId }, credentials);
                    const raw = current?.raw as Record<string, unknown> | undefined;
                    if (!raw?.extConfig || raw.trainSubType !== "oral") {
                        throw new Error("未能确认目标口语训练配置，已停止注入。请检查目标链接与登录凭证。");
                    }
                }

                const rubricFastPath = rubricMarkdown && credentials.trainSubType !== "oral"
                    ? resolveRubricFastPath(rubricMarkdown, body.structuredRubric) : null;
                if (rubricFastPath && !rubricFastPath.ok && rubricFastPath.blocked) throw new Error("结构化评分包含无法保真写入的字段，已停止，禁止AI回退覆盖原评分");

                let stepsCreated = 0;
                let flowsCreated = 0;
                let scoreItemsCreated = 0;
                let stepsDeleted = 0;
                let flowsDeleted = 0;

                // ─── 训练剧本注入 ──────────────────────────────────────

                if (scriptMarkdown) {
                    let steps: any[] = [];
                    let taskConfig: any = null;
                    const markdownFlowConfig = parseTrainingScriptFlowConfig(scriptMarkdown);
                    let flowConfig: ParsedFlowConfig = markdownFlowConfig;
                    const hasLLM = !!(llmSettings?.apiKey && llmSettings?.apiUrl && llmSettings?.model);

                    if (extractionMode === "llm" && hasLLM) {
                        // 纯 LLM 模式：所有字段用 LLM 提取
                        send({ type: "progress", phase: "script", message: "正在使用 AI 智能提取训练剧本配置...", current: 0, total: 1 });
                        try {
                            const extracted = await extractScriptConfig(scriptMarkdown, llmSettings);
                            steps = extracted.steps;
                            taskConfig = extracted.taskConfig;
                            flowConfig = markdownFlowConfig.flowType === "graph"
                                ? markdownFlowConfig
                                : extracted.flowConfig?.flowType === "graph" ? extracted.flowConfig : flowConfig;
                            send({ type: "progress", phase: "script", message: "AI 提取成功！", current: 1, total: 1 });
                        } catch (err) {
                            console.warn("LLM 剧本提取失败，回退到正则解析:", err);
                            send({ type: "progress", phase: "script", message: "AI 提取失败，回退到正则解析...", current: 0, total: 1 });
                        }
                    }

                    // 正则解析（regex 模式直接使用，hybrid 模式始终使用，LLM 失败时回退）
                    if (steps.length === 0) {
                        send({ type: "progress", phase: "script", message: "正在解析训练剧本配置...", current: 0, total: 1 });
                        steps = parseTrainingScript(scriptMarkdown);
                        flowConfig = markdownFlowConfig;
                    }

                    // 提取任务名称/描述：regex 和 hybrid 模式优先用正则
                    if (!taskConfig && (extractionMode === "regex" || extractionMode === "hybrid")) {
                        const regexConfig = parseTaskConfig(scriptMarkdown);
                        if (regexConfig) {
                            taskConfig = regexConfig;
                            send({ type: "progress", phase: "script", message: `正则提取任务名称：${regexConfig.trainTaskName || '(未找到)'}`, current: 0, total: 1 });
                        }
                    }

                    // hybrid 模式下，如果正则未提取到任务名称，尝试 LLM
                    if (extractionMode === "hybrid" && hasLLM && !taskConfig) {
                        try {
                            const extracted = await extractScriptConfig(scriptMarkdown, llmSettings);
                            taskConfig = extracted.taskConfig;
                            flowConfig = markdownFlowConfig.flowType === "graph"
                                ? markdownFlowConfig
                                : extracted.flowConfig?.flowType === "graph" ? extracted.flowConfig : flowConfig;
                        } catch (err) {
                            console.warn("LLM 任务名提取失败，继续:", err);
                        }
                    }

                    const looseTaskConfig = extractLooseTaskConfig(scriptMarkdown);
                    if (looseTaskConfig) {
                        taskConfig = {
                            trainTaskName:
                                String(taskConfig?.trainTaskName || "").trim() ||
                                looseTaskConfig.trainTaskName,
                            description:
                                String(taskConfig?.description || "").trim() ||
                                looseTaskConfig.description,
                        };
                        send({
                            type: "progress",
                            phase: "script",
                            message: `基础配置解析结果：${taskConfig.trainTaskName || "(未找到名称)"} / 描述${taskConfig.description ? "已提取" : "未提取"}`,
                            current: 0,
                            total: 1,
                        });
                    }

                    if (steps.length === 0) {
                        send({ type: "error", message: "训练剧本中未找到任何阶段，提取失败" });
                        controller.close();
                        return;
                    }

                    if (flowConfig.flowType === "graph" && injectMode === "append") {
                        send({ type: "error", message: "这份剧本包含非线性分支；“追加”模式会按顺序串联阶段。请选“全部清除后重建”，再注入完整分支。" });
                        controller.close();
                        return;
                    }
                    // 在封面生成、旧流程删除等任何平台写操作前核对所有分支。
                    const resolvedGraphEdges = resolveScriptFlowPlan(flowConfig, steps);
                    if (flowConfig.flowType === "graph") {
                        send({ type: "progress", phase: "script", message: `已校验非线性流程：${steps.length} 个阶段、${resolvedGraphEdges.length} 条指定连线`, current: 0, total: steps.length });
                    }

                    // Match the reviewed source stages before append filtering can change their indexes.
                    if (credentials.trainSubType === "oral" && body.injectKeyVocabularies === true) {
                        const sourceSteps = parseTrainingScript(scriptMarkdown);
                        if (sourceSteps.length !== steps.length || sourceSteps.some((source, index) => source.stepName !== steps[index].stepName)) {
                            throw new Error("词汇阶段与解析结果不一致，请使用正则解析或修正阶段名称后重试，避免跨阶段写入。");
                        }
                        const selected = body.vocabularyStageIndexes;
                        if (selected !== undefined && (!Array.isArray(selected) || selected.some((index: unknown) => !Number.isInteger(index) || Number(index) < 0 || Number(index) >= sourceSteps.length))) {
                            throw new Error("重点词汇阶段选择无效，请重新勾选。");
                        }
                        steps = steps.map((step, index) => {
                            const enabled = selected === undefined || selected.includes(index);
                            const source = sourceSteps[index];
                            if (enabled && source.keyVocabularyError) throw new Error(`阶段「${source.stepName}」重点词汇格式错误：${source.keyVocabularyError}`);
                            return { ...step, vocabularyPayload: enabled ? toPlatformVocabularies(source.keyVocabularies || []) : [] };
                        });
                        send({ type: "progress", phase: "script", message: `已选择注入 ${steps.reduce((count, step) => count + step.vocabularyPayload.length, 0)} 条阶段重点词汇`, current: 0, total: steps.length });
                    }

                    // Prepare only validated, eligible images. Background generation returns an
                    // uploaded resource (not a stage binding); node binding remains sequential below.
                    const imageStrategy = body.imageStrategy ?? "regenerate";
                    if (!["regenerate", "preserve", "missing"].includes(imageStrategy)) throw new Error("Invalid imageStrategy");
                    const imageConcurrency = body.imageConcurrency ?? 3;
                    const imageCacheMode = body.imageCacheMode ?? "reuse";
                    const imagePrepareOnly = body.imagePrepareOnly === true;
                    const imagePrepareIds = body.imagePrepareIds;
                    if (imagePrepareIds !== undefined && (!imagePrepareOnly || !Array.isArray(imagePrepareIds) || imagePrepareIds.some((id: unknown) => typeof id !== "string"))) {
                        throw new Error("imagePrepareIds requires imagePrepareOnly and an array of image IDs");
                    }
                    const [existingSteps, existingFlows, imageSourceConfiguration] = await Promise.all([
                        queryScriptSteps(finalTrainTaskId, credentials),
                        queryScriptFlows(finalTrainTaskId, credentials),
                        imageStrategy !== "regenerate" ? queryTrainingTaskConfiguration({ trainTaskId: finalTrainTaskId, courseId: finalCourseId }, credentials) : Promise.resolve(null),
                    ]);
                    if (imageStrategy !== "regenerate" && !imageSourceConfiguration) throw new Error("Cannot read existing image configuration; refusing destructive rebuild");
                    const preservedImages = resolveImagePreservation(imageStrategy, steps, getScriptNodes(existingSteps), imageSourceConfiguration?.trainTaskCover);
                    const { startId, endId } = extractStartEndIds(existingSteps);
                    if (!startId || !endId) throw new Error("未找到 START/END 节点，已停止图片准备和注入");
                    const existingNames = new Set(getScriptNodes(existingSteps).map(step => normalizeStageNameForAppend(step.stepDetailDTO?.stepName)));
                    const eligibleSteps = steps.filter(step => injectMode !== "append" || !existingNames.has(normalizeStageNameForAppend(step.stepName)));
                    const canSetBgImage = !!(injectBackgroundImage && finalCourseId && finalLibraryFolderId);
                    const shouldProcessCoverImage = injectCoverImage && injectMode !== "append";
                    const baseImageInput = {
                        trainName: taskConfig?.trainTaskName || "训练任务",
                        trainDescription: taskConfig?.description || "",
                        llmApiUrl: llmSettings?.apiUrl || "",
                        imageModel: imageModel || "",
                        imageProviderPriority: imageProviderPriority || "",
                    };
                    const imageJobs: ImagePreparationJob[] = [];
                    if (shouldProcessCoverImage && imageStrategy !== "preserve" && !preservedImages.cover && finalCourseId && taskConfig?.trainTaskName) {
                        const input = { ...baseImageInput, coverStylePrompt: (coverStylePrompt || "").trim() || undefined };
                        imageJobs.push({ id: "cover", fingerprint: input, generate: async () => {
                            const source = await generateCourseCoverImageSource({ ...input, arkApiKey: llmSettings?.apiKey, allowServerFallback }, credentials);
                            if (!source?.fileUrl) return null;
                            return source.fileId ? { fileId: source.fileId, fileUrl: source.fileUrl } : uploadCoverImageFromUrl(source.fileUrl, credentials);
                        } });
                    }
                    const backgroundJobIds = new Map<any, string>();
                    eligibleSteps.forEach((step, index) => {
                        if (!canSetBgImage || imageStrategy === "preserve" || preservedImages.backgrounds.get(String(step.stepName).trim())?.present) return;
                        const id = `background:${index + 1}`;
                        backgroundJobIds.set(step, id);
                        const input = { ...baseImageInput, stageName: step.stepName, stageDescription: step.description || "", backgroundStylePrompt: (backgroundStylePrompt || "").trim() || undefined };
                        imageJobs.push({ id, fingerprint: input, generate: () => generateBackgroundImage({ ...input, arkApiKey: llmSettings?.apiKey, allowServerFallback }, credentials) });
                    });
                    if (imagePrepareIds?.some((id: string) => !imageJobs.some(job => job.id === id))) throw new Error("Unknown imagePrepareIds");
                    if (body.imageRefreshIds !== undefined && (!Array.isArray(body.imageRefreshIds) || body.imageRefreshIds.some((id: unknown) => typeof id !== "string"))) throw new Error("Invalid imageRefreshIds");
                    const preparation = prepareImages(imagePrepareIds ? imageJobs.filter(job => imagePrepareIds.includes(job.id)) : imageJobs, {
                        scope: imagePreparationScope({ userId: credentials.userNid, courseId: finalCourseId, taskId: finalTrainTaskId, apiOrigin: credentials.apiOrigin, authorization: credentials.authorization, cookie: credentials.cookie, generationKey: llmSettings?.apiKey }),
                        concurrency: imageConcurrency, cacheMode: imageCacheMode, refreshIds: body.imageRefreshIds,
                        onResult: result => send({ type: "progress", phase: "script", message: `[image] ${result.id} ${result.failed ? "失败/待补图" : "准备完成"}; cache=${result.cache}; durationMs=${result.durationMs}; queueMs=${result.queueMs}`, current: 0, total: imageJobs.length }),
                    });
                    if (imagePrepareOnly) {
                        const results = await preparation.done;
                        const failures = results.filter(result => result.failed).map(result => result.id);
                        if (failures.length) send({ type: "error", message: `图片准备未全部完成：${failures.join(", ")}；可按imagePrepareIds单图补跑，不重建节点` });
                        else send({ type: "complete", message: "图片准备完成；仅生成/上传素材，未修改任务、阶段、评分或发布", summary: { stepsCreated: 0, flowsCreated: 0, scoreItemsCreated: 0, stepsDeleted: 0, flowsDeleted: 0 } });
                        controller.close();
                        return;
                    }
                    let trainTaskCover = preservedImages.cover || (await preparation.results.get("cover"))?.image || null;
                    if (!shouldProcessCoverImage) send({ type: "progress", phase: "script", message: "已跳过课程封面图注入", current: 0, total: steps.length });

                    // 3. 主注入路径完整更新基础配置：名称、描述、入口音色、封面图
                    if (finalCourseId && (taskConfig?.trainTaskName || taskConfig?.description || trainTaskCover)) {
                        send({ type: "progress", phase: "script", message: "正在更新任务基础配置（名称、描述、入口音色）...", current: 0, total: steps.length });
                        let currentConfig: Awaited<ReturnType<typeof queryTrainingTaskConfiguration>> | null = null;
                        if (!taskConfig?.trainTaskName || !taskConfig?.description || !trainTaskCover?.fileId) {
                            currentConfig = await queryTrainingTaskConfiguration(
                                {
                                    trainTaskId: finalTrainTaskId,
                                    courseId: finalCourseId,
                                },
                                credentials
                            );
                        }
                        const resolvedTrainTaskName =
                            String(taskConfig?.trainTaskName || "").trim() ||
                            String(currentConfig?.trainTaskName || "").trim();
                        const resolvedDescription =
                            String(taskConfig?.description || "").trim() ||
                            String(currentConfig?.description || "").trim();
                        const resolvedTrainTaskCover = trainTaskCover || currentConfig?.trainTaskCover || null;

                        if (resolvedTrainTaskName && resolvedDescription && resolvedTrainTaskCover?.fileId) {
                            const ok = await editConfiguration(
                                {
                                    trainTaskId: finalTrainTaskId,
                                    courseId: finalCourseId,
                                    trainTaskName: resolvedTrainTaskName,
                                    description: resolvedDescription,
                                    trainTaskCover: resolvedTrainTaskCover,
                                },
                                credentials
                            );
                            if (!ok) {
                                console.warn("[inject-route] 更新任务基础配置失败（前端不展示该提示）");
                                send({
                                    type: "progress",
                                    phase: "script",
                                    message: "任务基础配置写入失败，请检查 editConfiguration 接口返回",
                                    current: 0,
                                    total: steps.length,
                                });
                            } else {
                                send({
                                    type: "progress",
                                    phase: "script",
                                    message: `任务基础配置已写入：${resolvedTrainTaskName} / 描述${resolvedDescription ? "已写入" : "为空"}`,
                                    current: 0,
                                    total: steps.length,
                                });
                            }
                        } else {
                            const missingParts = [
                                resolvedTrainTaskName ? "" : "任务名称",
                                resolvedDescription ? "" : "任务描述",
                                resolvedTrainTaskCover?.fileId ? "" : "当前封面图",
                            ].filter(Boolean).join("、");
                            const isOnlyWaitingForDeferredCover =
                                deferBaseConfigurationUntilCoverReady &&
                                resolvedTrainTaskName &&
                                resolvedDescription &&
                                !resolvedTrainTaskCover?.fileId;
                            send({
                                type: "progress",
                                phase: "script",
                                message: isOnlyWaitingForDeferredCover
                                    ? "基础配置已提取，等待课程封面图生成后回写名称、描述和入场音色"
                                    : `基础配置缺少${missingParts}，已跳过名称/描述写入，避免触发平台配置接口错误`,
                                current: 0,
                                total: steps.length,
                            });
                        }
                    } else if (finalCourseId) {
                        send({ type: "progress", phase: "script", message: "未提取到任务名称/描述且无封面图，已跳过任务基础配置更新", current: 0, total: steps.length });
                    }

                    // 提前检测背景图能力
                    const shouldGenerateDigitalHumanAvatar = injectDigitalHuman && digitalHumanAvatarMode === "ai";

                    // Reuse the pre-image read-only snapshot; platform writes remain ordered.
                    const startStep = existingSteps.find((step) => step.stepId === startId)!;
                    const endStep = existingSteps.find((step) => step.stepId === endId)!;

                    const startIdsWithDefaultFlow = new Set(
                        existingFlows
                            .filter((flow) => isDefaultFlow(flow.isDefault))
                            .map((flow) => flow.scriptStepStartId)
                            .filter(Boolean)
                    );
                    let appendAnchorStepId: string | null = null;
                    let appendAnchorPosition: { x: number; y: number } | null = null;

                    // 全新创建模式：删除旧节点和连线
                    if (injectMode === "replace") {
                        const scriptNodes = getScriptNodes(existingSteps);
                        if (scriptNodes.length > 0 || existingFlows.length > 0) {
                            send({ type: "progress", phase: "script", message: `正在清除旧工作流（${existingFlows.length} 条连线，${scriptNodes.length} 个节点）...`, current: 0, total: steps.length });

                            // 先删连线
                            for (const flow of existingFlows) {
                                await deleteScriptFlow(finalTrainTaskId, flow.flowId, credentials);
                                flowsDeleted++;
                            }
                            startIdsWithDefaultFlow.clear();
                            // 再删节点
                            for (const step of scriptNodes) {
                                await deleteScriptStep(finalTrainTaskId, step.stepId, credentials);
                                stepsDeleted++;
                            }
                        }
                    } else {
                        const scriptNodes = getScriptNodes(existingSteps);
                        const existingStageNames = new Set(
                            scriptNodes
                                .map((step) => normalizeStageNameForAppend(step.stepDetailDTO?.stepName))
                                .filter(Boolean)
                        );
                        const originalStepCount = steps.length;
                        steps = steps.filter((step) => {
                            const normalizedName = normalizeStageNameForAppend(step?.stepName);
                            return !normalizedName || !existingStageNames.has(normalizedName);
                        });

                        const skippedCount = originalStepCount - steps.length;
                        if (skippedCount > 0) {
                            send({
                                type: "progress",
                                phase: "script",
                                message: `追加模式已跳过 ${skippedCount} 个已存在阶段，不会重新生成这些阶段的背景图`,
                                current: 0,
                                total: Math.max(steps.length, 1),
                            });
                        }

                        const lastExistingNode = findLastScriptNode(scriptNodes);
                        if (lastExistingNode) {
                            appendAnchorStepId = lastExistingNode.stepId;
                            appendAnchorPosition = {
                                x: getNodeX(lastExistingNode),
                                y: getNodeY(lastExistingNode),
                            };
                        }
                    }

                    // 以平台现有 START/END 坐标和实际连线关系规划节点位置。
                    const useGraphFlow = flowConfig.flowType === "graph";
                    const plannedLayout = planStepLayout({
                        stepCount: steps.length,
                        steps,
                        edges: useGraphFlow ? resolvedGraphEdges : [],
                        startPosition: startStep.positionDTO,
                        endPosition: endStep.positionDTO,
                        appendAnchorPosition,
                    });
                    const createdStepIds: string[] = [];
                    const customDigitalHumanCache = new Map<string, ResolvedDigitalHumanConfig>();
                    const existingDigitalHumanByExactKey = new Map<string, ResolvedDigitalHumanConfig>();
                    const existingDigitalHumanByName = new Map<string, ResolvedDigitalHumanConfig>();
                    const reusableDigitalHumanConfigs: ResolvedDigitalHumanConfig[] = [];
                    let availableVoiceCandidates: VoiceCandidate[] = [];
                    const generatedAvatarCache = new Map<string, { avatarNid: string; avatarUrl: string }>();

                    if (steps.length === 0) {
                        send({
                            type: "phase_complete",
                            phase: "script",
                            message: injectMode === "append"
                                ? "追加模式下未发现需要新增的阶段，已跳过训练剧本节点注入"
                                : "训练剧本中未找到需要注入的阶段",
                        });
                    } else {
                    if (injectDigitalHuman) {
                        send({
                            type: "progress",
                            phase: "script",
                            message: "正在查询账号可配置音色...",
                            current: 0,
                            total: steps.length,
                        });
                        try {
                            const ownerVoiceTrainings = await listOwnerVoiceTrainings(
                                { voiceTemplateType: "ONLINE_DOUBAO" },
                                credentials
                            );
                            availableVoiceCandidates = toVoiceCandidates(ownerVoiceTrainings, "voice-training");
                            send({
                                type: "progress",
                                phase: "script",
                                message: `已读取 ${ownerVoiceTrainings.length} 个可配置音色，其中 ${availableVoiceCandidates.length} 个可用于数字人创建`,
                                current: 0,
                                total: steps.length,
                            });
                        } catch (voiceListErr) {
                            console.warn("[inject-route] 查询可配置音色异常:", voiceListErr);
                            send({
                                type: "progress",
                                phase: "script",
                                message: "查询账号可配置音色失败，将回退已有数字人的音色参数",
                                current: 0,
                                total: steps.length,
                            });
                        }

                        if (finalCourseId) {
                            send({
                                type: "progress",
                                phase: "script",
                                message: "正在查询课程已有数字人，优先复用同名配置...",
                                current: 0,
                                total: steps.length,
                            });

                            try {
                                const ownerDigitalHumans = await listOwnerDigitalHumans(
                                    {
                                        courseId: finalCourseId,
                                        libraryFolderId: finalLibraryFolderId,
                                    },
                                    credentials
                                );

                                for (const item of ownerDigitalHumans) {
                                    const baseConfig = toResolvedDigitalHumanConfig(item);
                                    if (!baseConfig) continue;
                                    const accountVoiceCandidate =
                                        availableVoiceCandidates.find(
                                            (candidate) =>
                                                candidate.voiceNid === baseConfig.voiceNid
                                        ) || null;
                                    const config: ResolvedDigitalHumanConfig = {
                                        ...baseConfig,
                                        voiceGender:
                                            baseConfig.voiceGender === "unknown"
                                                ? inferVoiceCandidateGender(accountVoiceCandidate)
                                                : baseConfig.voiceGender,
                                        voiceAgeGroup:
                                            baseConfig.voiceAgeGroup === "unknown"
                                                ? inferVoiceCandidateAgeGroup(accountVoiceCandidate)
                                                : baseConfig.voiceAgeGroup,
                                    };
                                    const voiceCandidate = toVoiceCandidate(item, "digital-human");
                                    if (voiceCandidate) availableVoiceCandidates.push(voiceCandidate);

                                    const exactKey = buildDigitalHumanExactKey(
                                        config.nameKey,
                                        config.voiceNid,
                                        config.avatarNid
                                    );
                                    reusableDigitalHumanConfigs.push(config);
                                    if (!existingDigitalHumanByExactKey.has(exactKey)) {
                                        existingDigitalHumanByExactKey.set(exactKey, config);
                                    }
                                    if (!existingDigitalHumanByName.has(config.nameKey)) {
                                        existingDigitalHumanByName.set(config.nameKey, config);
                                    }
                                }

                                if (ownerDigitalHumans.length > 0) {
                                    send({
                                        type: "progress",
                                        phase: "script",
                                        message: `已读取 ${ownerDigitalHumans.length} 个已有数字人，其中 ${reusableDigitalHumanConfigs.length} 个可作为账号内安全参数源`,
                                        current: 0,
                                        total: steps.length,
                                    });
                                }
                            } catch (digitalHumanListErr) {
                                console.warn("[inject-route] 查询已有数字人异常:", digitalHumanListErr);
                                send({
                                    type: "progress",
                                    phase: "script",
                                    message: "查询已有数字人失败，将按需新建数字人",
                                    current: 0,
                                    total: steps.length,
                                });
                            }
                        }

                    } // 数字人资源查询仅在开启数字人时执行

                    send({
                        type: "start",
                        phase: "script",
                        message: `开始注入训练剧本，共 ${steps.length} 个新增阶段...`,
                        total: steps.length,
                    });

                    for (let i = 0; i < steps.length; i++) {
                        const step = steps[i];

                        const preservedBackground = preservedImages.backgrounds.get(String(step.stepName).trim());
                        const bgJobId = backgroundJobIds.get(step);
                        const bgImage = bgJobId ? (await preparation.results.get(bgJobId))?.image || null : null;

                        // 创建节点
                        send({
                            type: "progress",
                            phase: "script",
                            message: `正在创建节点 ${i + 1}/${steps.length}：${step.stepName}`,
                            current: i + 1,
                            total: steps.length,
                        });

                        const position = plannedLayout.positions[i];
                        const trainerName = step.trainerName || "训练引导员";
                        let agentId = "";
                        let avatarNid = "";
                        let agentVoiceId: string | undefined;
                        let customDigitalHuman = "";
                        if (injectDigitalHuman) {
                            const requestedAgentId = cleanDigitalHumanValue(step.agentId);
                            const requestedAvatarNid = cleanDigitalHumanValue(step.avatarNid);
                            const digitalHumanNameKey = normalizeDigitalHumanNameForReuse(trainerName);
                            const requestedVoiceCandidate = availableVoiceCandidates.find(
                                (candidate) => candidate.voiceNid === requestedAgentId
                            ) || null;
                            const sameNameDigitalHuman = reusableDigitalHumanConfigs.find(
                                (item) => item.nameKey === digitalHumanNameKey
                            ) || null;
                            const configuredGender = normalizeDigitalHumanGender(step.trainerGender);
                            const inferredRoleGender = inferDigitalHumanGender(
                                trainerName,
                                step.description,
                                step.llmPrompt,
                                step.prologue,
                            );
                            const requestedVoiceGender = inferVoiceCandidateGender(requestedVoiceCandidate);
                            const preferredGender: DigitalHumanGender =
                                configuredGender !== "unknown"
                                    ? configuredGender
                                    : inferredRoleGender !== "unknown"
                                        ? inferredRoleGender
                                        : requestedVoiceGender !== "unknown"
                                            ? requestedVoiceGender
                                            : sameNameDigitalHuman?.voiceGender !== "unknown"
                                                ? sameNameDigitalHuman?.voiceGender || "male"
                                                : "male";
                            const configuredAgeGroup = normalizeDigitalHumanAgeGroup(
                                step.trainerAgeGroup
                            );
                            const inferredRoleAgeGroup = inferDigitalHumanRoleAgeGroup(
                                trainerName,
                                [step.description, step.llmPrompt, step.prologue]
                                    .filter(Boolean)
                                    .join(" "),
                            );
                            const requestedVoiceAgeGroup =
                                inferVoiceCandidateAgeGroup(requestedVoiceCandidate);
                            const preferredAgeGroup: DigitalHumanAgeGroup =
                                configuredAgeGroup !== "unknown"
                                    ? configuredAgeGroup
                                    : inferredRoleAgeGroup !== "unknown"
                                        ? inferredRoleAgeGroup
                                        : requestedVoiceAgeGroup !== "unknown"
                                            ? requestedVoiceAgeGroup
                                            : sameNameDigitalHuman?.voiceAgeGroup !== "unknown"
                                                ? sameNameDigitalHuman?.voiceAgeGroup || "adult"
                                                : "adult";
                            const digitalHumanCacheKey =
                                `${digitalHumanNameKey}::${preferredGender}::${preferredAgeGroup}`;
                            const requestedExactKey = buildDigitalHumanExactKey(
                                digitalHumanNameKey,
                                requestedAgentId,
                                requestedAvatarNid
                            );
                            const requestedExactDigitalHuman =
                                requestedAgentId && requestedAvatarNid
                                    ? existingDigitalHumanByExactKey.get(requestedExactKey) || null
                                    : null;
                            const exactExistingDigitalHuman =
                                requestedExactDigitalHuman &&
                                isDigitalHumanGenderCompatible(
                                    preferredGender,
                                    requestedExactDigitalHuman.voiceGender
                                ) &&
                                isDigitalHumanAgeGroupCompatible(
                                    preferredAgeGroup,
                                    requestedExactDigitalHuman.voiceAgeGroup
                                )
                                    ? requestedExactDigitalHuman
                                    : findReusableDigitalHumanByName(
                                        reusableDigitalHumanConfigs,
                                        digitalHumanNameKey,
                                        preferredGender,
                                        preferredAgeGroup
                                    );
                            const exactMatchedDigitalHumans = reusableDigitalHumanConfigs.filter(
                                (item) =>
                                    item.voiceGender === preferredGender &&
                                    item.voiceAgeGroup === preferredAgeGroup
                            );
                            const compatibleDigitalHumans = reusableDigitalHumanConfigs.filter(
                                (item) =>
                                    isDigitalHumanGenderCompatible(
                                        preferredGender,
                                        item.voiceGender
                                    ) &&
                                    isDigitalHumanAgeGroupCompatible(
                                        preferredAgeGroup,
                                        item.voiceAgeGroup
                                    )
                            );
                            const fallbackDigitalHuman =
                                exactExistingDigitalHuman ||
                                exactMatchedDigitalHumans[0] ||
                                compatibleDigitalHumans[0] ||
                                null;
                            let digitalHumanConfig =
                                customDigitalHumanCache.get(digitalHumanCacheKey) ||
                                (shouldGenerateDigitalHumanAvatar ? null : exactExistingDigitalHuman) ||
                                null;
                            agentId =
                                fallbackDigitalHuman?.voiceNid ||
                                (isDigitalHumanGenderCompatible(
                                    preferredGender,
                                    requestedVoiceGender
                                ) &&
                                isDigitalHumanAgeGroupCompatible(
                                    preferredAgeGroup,
                                    requestedVoiceAgeGroup
                                )
                                    ? requestedAgentId
                                    : "") ||
                                (preferredGender === "male" &&
                                preferredAgeGroup === "adult"
                                    ? "Tg3LpKo28D"
                                    : "");
                            avatarNid =
                                fallbackDigitalHuman?.avatarNid ||
                                requestedAvatarNid ||
                                (preferredGender === "male" &&
                                preferredAgeGroup === "adult"
                                    ? "hnuOVqMu8b"
                                    : "");
                            agentVoiceId = fallbackDigitalHuman?.agentVoiceId;
                            let resolvedVoiceName = fallbackDigitalHuman?.voiceName;
                            const selectedAccountVoice =
                                !digitalHumanConfig
                                    ? selectBestVoiceCandidate(
                                        availableVoiceCandidates,
                                        {
                                            preferredName: requestedAgentId,
                                            preferredVoiceNid: requestedAgentId,
                                            preferredGender,
                                            preferredAgeGroup,
                                            roleName: trainerName,
                                            roleDescription: step.description,
                                            avatarDescription: step.llmPrompt,
                                            fallbackToFirst: availableVoiceCandidates.length > 0 && !fallbackDigitalHuman,
                                        }
                                    )
                                    : null;
                            if (selectedAccountVoice && (!exactExistingDigitalHuman || shouldGenerateDigitalHumanAvatar)) {
                                agentId = selectedAccountVoice.voiceNid || agentId;
                                agentVoiceId = selectedAccountVoice.voiceType || agentVoiceId;
                                resolvedVoiceName = selectedAccountVoice.voiceName || resolvedVoiceName;
                            }

                            if (!digitalHumanConfig && shouldGenerateDigitalHumanAvatar) {
                                let generatedAvatar = generatedAvatarCache.get(digitalHumanCacheKey) || null;
                                if (!generatedAvatar) {
                                    send({
                                        type: "progress",
                                        phase: "script",
                                        message: `正在为数字人「${trainerName}」生成并上传 AI 头像...`,
                                        current: i + 1,
                                        total: steps.length,
                                    });
                                    try {
                                        const trainName = taskConfig?.trainTaskName || "训练任务";
                                        const trainDesc = taskConfig?.description || "";
                                        const result = await generateAndSyncDigitalHumanAvatar(
                                            {
                                                trainName,
                                                trainDescription: trainDesc,
                                                trainerName,
                                                stageName: step.stepName,
                                                stageDescription: step.description || "",
                                                courseId: finalCourseId,
                                                libraryFolderId: finalLibraryFolderId,
                                                baseAvatarNid: avatarNid,
                                                avatarGender: preferredGender,
                                                avatarAgeGroup: preferredAgeGroup,
                                                avatarStylePrompt: String(digitalHumanAvatarStylePrompt || "").trim() || undefined,
                                                arkApiKey: llmSettings?.apiKey,
                                                llmApiUrl: llmSettings?.apiUrl,
                                                imageModel: imageModel || undefined,
                                                imageProviderPriority,
                                                userNid: credentials.userNid,
                                                allowServerFallback,
                                            },
                                            credentials
                                        );
                                        if (result?.avatarNid) {
                                            generatedAvatar = {
                                                avatarNid: result.avatarNid,
                                                avatarUrl: result.avatarUrl,
                                            };
                                            generatedAvatarCache.set(digitalHumanCacheKey, generatedAvatar);
                                            send({
                                                type: "progress",
                                                phase: "script",
                                                message: `AI 头像已同步：${trainerName}`,
                                                current: i + 1,
                                                total: steps.length,
                                            });
                                        } else {
                                            send({
                                                type: "progress",
                                                phase: "script",
                                                message: `AI 头像生成或同步失败，将改用账号已有数字人参数：${trainerName}`,
                                                current: i + 1,
                                                total: steps.length,
                                            });
                                        }
                                    } catch (avatarErr) {
                                        console.warn("[inject-route] AI 数字人头像生成/同步异常:", avatarErr);
                                        send({
                                            type: "progress",
                                            phase: "script",
                                            message: `AI 头像生成异常，将改用账号已有数字人参数：${trainerName}`,
                                            current: i + 1,
                                            total: steps.length,
                                        });
                                    }
                                }

                                if (generatedAvatar?.avatarNid) {
                                    avatarNid = generatedAvatar.avatarNid;
                                } else if (exactExistingDigitalHuman) {
                                    digitalHumanConfig = exactExistingDigitalHuman;
                                }
                            }

                            if (!digitalHumanConfig) {
                                send({
                                    type: "progress",
                                    phase: "script",
                                    message: shouldGenerateDigitalHumanAvatar
                                        ? `正在配置数字人：${trainerName}（使用 AI 头像和账号内可用音色）`
                                        : fallbackDigitalHuman
                                        ? `正在配置数字人：${trainerName}（使用账号内「${describeDigitalHuman(fallbackDigitalHuman)}」的可用形象/音色参数）`
                                        : `正在配置数字人：${trainerName}`,
                                    current: i + 1,
                                    total: steps.length,
                                });
                                try {
                                    const customDigitalHuman = await createCustomDigitalHuman(
                                        {
                                            digitalHumanName: trainerName,
                                            voiceNid: agentId,
                                            avatarNid,
                                        },
                                        credentials
                                    ) || "";
                                    if (customDigitalHuman) {
                                        digitalHumanConfig = {
                                            customNid: customDigitalHuman,
                                            digitalHumanName: trainerName,
                                            nameKey: digitalHumanNameKey,
                                            avatarNid,
                                            voiceNid: agentId,
                                            agentVoiceId,
                                            voiceName: resolvedVoiceName,
                                            voiceGender: (() => {
                                                const selectedGender =
                                                    inferVoiceCandidateGender(selectedAccountVoice);
                                                return selectedGender === "unknown"
                                                    ? preferredGender
                                                    : selectedGender;
                                            })(),
                                            voiceAgeGroup: (() => {
                                                const selectedAgeGroup =
                                                    inferVoiceCandidateAgeGroup(selectedAccountVoice);
                                                return selectedAgeGroup === "unknown"
                                                    ? preferredAgeGroup
                                                    : selectedAgeGroup;
                                            })(),
                                            source: "created",
                                        };
                                        customDigitalHumanCache.set(digitalHumanCacheKey, digitalHumanConfig);
                                        if (digitalHumanNameKey && !existingDigitalHumanByName.has(digitalHumanNameKey)) {
                                            existingDigitalHumanByName.set(digitalHumanNameKey, digitalHumanConfig);
                                        }
                                        send({
                                            type: "progress",
                                            phase: "script",
                                            message: `数字人配置成功：${describeDigitalHuman(digitalHumanConfig)}`,
                                            current: i + 1,
                                            total: steps.length,
                                        });
                                    } else {
                                        send({
                                            type: "progress",
                                            phase: "script",
                                            message: `数字人配置失败，将继续创建节点：${trainerName}`,
                                            current: i + 1,
                                            total: steps.length,
                                        });
                                    }
                                } catch (digitalHumanErr) {
                                    console.warn("[inject-route] 数字人配置异常:", digitalHumanErr);
                                    send({
                                        type: "progress",
                                        phase: "script",
                                        message: `数字人配置异常，将继续创建节点：${trainerName}`,
                                        current: i + 1,
                                        total: steps.length,
                                    });
                                }
                            } else {
                                agentId = digitalHumanConfig.voiceNid || agentId;
                                avatarNid = digitalHumanConfig.avatarNid || avatarNid;
                                agentVoiceId = digitalHumanConfig.agentVoiceId || agentVoiceId;
                                customDigitalHumanCache.set(digitalHumanCacheKey, digitalHumanConfig);
                                send({
                                    type: "progress",
                                    phase: "script",
                                    message: `复用已有数字人：${describeDigitalHuman(digitalHumanConfig)}`,
                                    current: i + 1,
                                    total: steps.length,
                                });
                            }

                            customDigitalHuman = digitalHumanConfig?.customNid || "";
                        }

                        const newStepId = await createScriptStep(
                            finalTrainTaskId,
                            {
                                stepExtProperty: credentials.trainSubType === "oral" ? { keyVocabularies: step.vocabularyPayload || [] } : undefined,
                                stepName: step.stepName,
                                description: step.description,
                                prologue: step.prologue,
                                modelId: step.modelId || "deepseek-v4.1-flash-1017",
                                llmPrompt: step.llmPrompt,
                                trainerName,
                                interactiveRounds: step.interactiveRounds,
                                agentId,
                                agentVoiceId,
                                avatarNid,
                                scriptStepCover: step.scriptStepCover,
                                injectDigitalHuman,
                                customDigitalHuman: customDigitalHuman || null,
                                // 不在创建时设置 backgroundTheme，改为创建后用 editScriptStep
                            },
                            position,
                            credentials
                        );

                        if (!newStepId) {
                            send({ type: "error", message: `创建节点「${step.stepName}」失败，注入已中止` });
                            controller.close();
                            return;
                        }

                        // 创建成功后，用 editScriptStep 写入场景配置、数字人和背景图等完整字段
                        if (finalCourseId && finalLibraryFolderId) {
                            console.log("[inject-route] 正在调用 editScriptStep 写入场景配置, stepId=", newStepId);
                            send({
                                type: "progress",
                                phase: "script",
                                message: bgImage ? "正在写入场景配置与背景图..." : "正在写入场景配置...",
                                current: i + 1,
                                total: steps.length,
                            });
                            try {
                                const editOk = await editScriptStep(
                                    finalTrainTaskId,
                                    newStepId,
                                    {
                                        stepExtProperty: credentials.trainSubType === "oral" ? { keyVocabularies: step.vocabularyPayload || [] } : undefined,
                                        stepName: step.stepName,
                                        description: step.description,
                                        prologue: step.prologue,
                                        modelId: step.modelId || "deepseek-v4.1-flash-1017",
                                        llmPrompt: step.llmPrompt,
                                        trainerName,
                                        interactiveRounds: step.interactiveRounds,
                                        agentId,
                                        agentVoiceId,
                                        avatarNid,
                                        scriptStepCover: bgImage ? {
                                            fileId: bgImage.fileId,
                                            fileUrl: bgImage.fileUrl,
                                        } : (preservedBackground ? preservedBackground.cover : (step.scriptStepCover || {})),
                                        backgroundTheme: bgImage?.fileId || preservedBackground?.theme || null,
                                        injectDigitalHuman,
                                        customDigitalHuman: customDigitalHuman || null,
                                    },
                                    finalCourseId,
                                    finalLibraryFolderId,
                                    position,
                                    credentials
                                );
                                if (editOk) {
                                    send({
                                        type: "progress",
                                        phase: "script",
                                        message: bgImage ? "场景配置与背景图设置成功" : "场景配置设置成功",
                                        current: i + 1,
                                        total: steps.length,
                                    });
                                } else {
                                    send({
                                        type: "progress",
                                        phase: "script",
                                        message: `场景配置设置失败（editScriptStep 返回错误）`,
                                        current: i + 1,
                                        total: steps.length,
                                    });
                                }
                            } catch (editErr) {
                                console.error("[inject-route] editScriptStep 异常:", editErr);
                                send({ type: "progress", phase: "script", message: `场景配置设置异常: ${editErr instanceof Error ? editErr.message : String(editErr)}`, current: i + 1, total: steps.length });
                            }
                        }

                        createdStepIds.push(newStepId);
                        stepsCreated++;
                    }

                    // 创建连线
                    send({
                        type: "progress",
                        phase: "script",
                        message: useGraphFlow ? "正在按非线性跳转关系创建节点连线..." : "正在创建节点连线...",
                        current: steps.length,
                        total: steps.length,
                    });

                    const createdFlowKeys = new Set<string>();
                    const createFlowOnce = async (
                        fromId: string,
                        toId: string,
                        condition: string,
                        transitionPrompt: string,
                        explicitDefault?: number | boolean | string,
                    ): Promise<boolean> => {
                        const key = `${fromId}__${toId}__${condition}`;
                        if (createdFlowKeys.has(key)) return false;
                        const shouldBeDefault = explicitDefault === undefined
                            ? !startIdsWithDefaultFlow.has(fromId)
                            : isDefaultFlow(explicitDefault);
                        if (shouldBeDefault && startIdsWithDefaultFlow.has(fromId)) {
                            throw new Error(`连线默认分支冲突：节点 ${fromId} 已有默认连线，请检查非线性跳转关系的 isDefault。`);
                        }

                        const ok = await createScriptFlow(
                            finalTrainTaskId,
                            fromId,
                            toId,
                            condition,
                            transitionPrompt,
                            credentials,
                            { isDefault: shouldBeDefault }
                        );
                        if (!ok) {
                            throw new Error(`创建节点连线失败：${fromId} → ${toId}，跳转条件 ${condition || "（空）"}。已停止注入，请检查平台返回。`);
                        }
                        createdFlowKeys.add(key);
                        flowsCreated++;
                        if (shouldBeDefault) {
                            startIdsWithDefaultFlow.add(fromId);
                        }
                        return true;
                    };

                    if (useGraphFlow) {
                        const incomingNodeIndexes = new Set<number>();
                        const outgoingNodeIndexes = new Set<number>();

                        resolvedGraphEdges.forEach(({ from, to }) => {
                            if (typeof to === "number") incomingNodeIndexes.add(to);
                            if (typeof from === "number" && to !== "START") outgoingNodeIndexes.add(from);
                        });

                        const explicitStartEdges = resolvedGraphEdges.filter(({ from, to }) => from === "START" && typeof to === "number");
                        if (explicitStartEdges.length > 0) {
                            for (const { to, edge } of explicitStartEdges) {
                                if (typeof to !== "number") continue;
                                await createFlowOnce(
                                    startId,
                                    createdStepIds[to],
                                    edge.condition || "",
                                    edge.transitionPrompt || "",
                                    edge.isDefault,
                                );
                            }
                        } else {
                            const entryIndexes = steps
                                .map((_, index) => index)
                                .filter((index) => !incomingNodeIndexes.has(index));
                            const effectiveEntries = entryIndexes.length > 0 ? entryIndexes : [0];
                            for (const index of effectiveEntries) {
                                await createFlowOnce(
                                    startId,
                                    createdStepIds[index],
                                    effectiveEntries.length > 1 ? (steps[index].stepName || `入口${index + 1}`) : "",
                                    ""
                                );
                            }
                        }

                        for (const { from, to, edge } of resolvedGraphEdges) {
                            if (from === "START") continue;
                            if (from === "END" || to === "START") continue;
                            if (typeof from !== "number") continue;

                            const fromId = createdStepIds[from];
                            const toId = to === "END"
                                ? endId
                                : typeof to === "number"
                                    ? createdStepIds[to]
                                    : "";
                            if (!fromId || !toId) continue;

                            await createFlowOnce(
                                fromId,
                                toId,
                                edge.condition || steps[from]?.flowCondition || "下一步",
                                edge.transitionPrompt || "",
                                edge.isDefault,
                            );
                        }

                        const terminalIndexes = steps
                            .map((_, index) => index)
                            .filter((index) => !outgoingNodeIndexes.has(index));
                        for (const index of terminalIndexes) {
                            const step = steps[index];
                            await createFlowOnce(
                                createdStepIds[index],
                                endId,
                                step.flowCondition || "训练结束",
                                step.transitionPrompt || ""
                            );
                        }
                        const storedFlowKeys = new Set((await queryScriptFlows(finalTrainTaskId, credentials))
                            .map((flow) => `${flow.scriptStepStartId}__${flow.scriptStepEndId}__${flow.flowCondition || ""}`));
                        const missingFlowKeys = [...createdFlowKeys].filter((key) => !storedFlowKeys.has(key));
                        if (missingFlowKeys.length > 0) {
                            throw new Error(`平台连线回读校验失败：提交了 ${createdFlowKeys.size} 条，仍缺少 ${missingFlowKeys.length} 条。请刷新平台核对后重试；本次不会报告注入成功。`);
                        }
                    } else {
                        // START/已有最后节点 → 第一个新增节点
                        await createFlowOnce(
                            appendAnchorStepId || startId,
                            createdStepIds[0],
                            appendAnchorStepId ? (steps[0].stepName || "下一步") : "",
                            ""
                        );

                        // 各节点间连线
                        for (let i = 0; i < steps.length - 1; i++) {
                            const condition = steps[i].flowCondition || steps[i + 1].stepName || "下一步";
                            const transition = steps[i].transitionPrompt || "";
                            await createFlowOnce(
                                createdStepIds[i],
                                createdStepIds[i + 1],
                                condition,
                                transition
                            );
                        }

                        // 最后节点 → END
                        const lastStep = steps[steps.length - 1];
                        await createFlowOnce(
                            createdStepIds[createdStepIds.length - 1],
                            endId,
                            lastStep.flowCondition || "训练结束",
                            lastStep.transitionPrompt || ""
                        );
                    }

                    // 边界卡片放到整个图谱的左右两侧，避免 END 被新卡片覆盖。
                    const moveStart = injectMode === "replace" || !appendAnchorStepId;
                    const boundaryMoves = moveStart
                        ? [
                            { step: startStep, position: plannedLayout.startPosition },
                            { step: endStep, position: plannedLayout.endPosition },
                        ]
                        : [{ step: endStep, position: plannedLayout.endPosition }];
                    send({
                        type: "progress",
                        phase: "script",
                        message: moveStart
                            ? "正在将开始和结束卡片放到流程两侧..."
                            : "正在将结束卡片移到新增流程右侧...",
                        current: steps.length,
                        total: steps.length,
                    });
                    for (const { step, position } of boundaryMoves) {
                        const moved = await editScriptStepDetailDTO(
                            finalTrainTaskId,
                            step.stepId,
                            step.stepDetailDTO,
                            finalCourseId,
                            finalLibraryFolderId,
                            position,
                            credentials
                        );
                        if (!moved) {
                            send({ type: "error", message: `卡片布局写入失败：${step.stepDetailDTO.nodeType} 位置未更新` });
                            controller.close();
                            return;
                        }
                    }

                    send({ type: "phase_complete", phase: "script", message: `训练剧本注入完成：${stepsCreated} 个节点，${flowsCreated} 条连线` });
                    }
                }

                // ─── 评分标准注入 ──────────────────────────────────────

                if (rubricMarkdown && credentials.trainSubType !== "oral") {
                    let items: any[] = [];

                    // Deterministic / exact platform data avoids a second model extraction.
                    if (rubricFastPath?.ok) {
                        items = rubricFastPath.items;
                        send({ type: "progress", phase: "rubric", message: `评分标准结构化直通：${rubricFastPath.source}，跳过AI提取`, current: 1, total: 1 });
                    }
                    // Fall back only when structured input could not be validated.
                    if (items.length === 0 && extractionMode !== "regex" && llmSettings?.apiKey && llmSettings?.apiUrl && llmSettings?.model) {
                        send({
                            type: "progress",
                            phase: "rubric",
                            message: "正在使用 AI 智能提取评分标准...",
                            current: 0,
                            total: 1,
                        });
                        try {
                            items = await extractRubricConfig(rubricMarkdown, llmSettings);
                            send({ type: "progress", phase: "rubric", message: "AI 提取成功！", current: 1, total: 1 });
                        } catch (err) {
                            console.warn("LLM 评分标准提取失败，回退到正则解析:", err);
                            send({ type: "progress", phase: "rubric", message: "AI 提取失败，回退到正则规则解析...", current: 0, total: 1 });
                        }
                    }

                    // 2. 如果 LLM 提取失败或未提供配置，回退到正则解析
                    if (items.length === 0) {
                        items = parseRubricMarkdown(rubricMarkdown);
                    }

                    if (items.length === 0) {
                        send({ type: "error", message: "评分标准中未找到任何评分项，提取失败" });
                        controller.close();
                        return;
                    }

                    send({
                        type: "start",
                        phase: "rubric",
                        message: `开始注入评分标准，共 ${items.length} 个评分项...`,
                        total: items.length,
                    });

                    for (let i = 0; i < items.length; i++) {
                        const item = items[i];
                        send({
                            type: "progress",
                            phase: "rubric",
                            message: `正在创建评分项 ${i + 1}/${items.length}：${item.itemName}（${item.score}分）`,
                            current: i + 1,
                            total: items.length,
                        });

                        const scoreResult = await createScoreItem(finalTrainTaskId, item, credentials);
                        if (!scoreResult.itemId) {
                            send({ type: "error", message: `创建评分项「${item.itemName}」失败: ${scoreResult.error || '未知错误'}` });
                            controller.close();
                            return;
                        }
                        scoreItemsCreated++;
                    }

                    send({ type: "phase_complete", phase: "rubric", message: `评分标准注入完成：${scoreItemsCreated} 个评分项` });
                }

                // ─── 完成 ─────────────────────────────────────────────

                send({
                    type: "complete",
                    message: "所有内容注入成功！请前往智慧树平台刷新对应任务页面查看结果。",
                    summary: {
                        stepsCreated,
                        flowsCreated,
                        scoreItemsCreated,
                        stepsDeleted,
                        flowsDeleted,
                    },
                });
                controller.close();
            } catch (error) {
                console.error("注入失败:", error);
                try {
                    send({
                        type: "error",
                        message: error instanceof Error ? error.message : "注入过程中发生未知错误",
                    });
                    controller.close();
                } catch {
                    // 忽略
                }
            }
        },
    });

    return new Response(stream, {
        headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
        },
    });
}
