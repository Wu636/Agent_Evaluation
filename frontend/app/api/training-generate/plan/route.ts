import { parseTrainingType, withOralTrainingContext, type TrainingType } from "@/lib/oral-training/config";
/**
 * POST /api/training-generate/plan
 * 训练剧本模块规划 API
 */

import { NextRequest, NextResponse } from "next/server";
import { resolveLlmApiKey } from "@/lib/server-llm-fallback";
import { MODEL_NAME_MAPPING } from "@/lib/config";
import { ApiConfig } from "@/lib/llm/types";
import { planTrainingScriptModules, validateTrainingScriptPlan } from "@/lib/training-generator/generator";
import { TeacherDocSource, TrainingFlowPlanningPreference } from "@/lib/training-generator/types";
import { convertDocxToText } from "@/lib/converters/docx-converter";
import WordExtractor from "word-extractor";

export const runtime = "nodejs";
export const maxDuration = 180;

function normalizeFlowPreference(value: unknown): TrainingFlowPlanningPreference {
    return value === "linear" || value === "graph" ? value : "auto";
}

function normalizeTeacherDocSource(value: unknown): TeacherDocSource {
    return value === "extracted" ? "extracted" : "original";
}

export async function POST(request: NextRequest) {
    try {
        let trainingType: TrainingType | undefined;
        let teacherDocContent = "";
        let teacherDocName = "文档";
        let apiKey = "";
        let apiUrl = "";
        let model = "";
        let planningFeedback = "";
        let flowPreference: TrainingFlowPlanningPreference = "auto";
        let usePreviousPlan = false;
        let currentPlan = undefined;
        let previousPlan = undefined;
        let teacherDocSource: TeacherDocSource = "original";

        const contentType = request.headers.get("content-type") || "";

        if (contentType.includes("multipart/form-data")) {
            const formData = await request.formData();
            trainingType = parseTrainingType(formData.get("trainingType"));
            const file = formData.get("file") as File | null;
            teacherDocName = formData.get("teacherDocName") as string || "文档";
            planningFeedback = formData.get("planningFeedback") as string || "";
            flowPreference = normalizeFlowPreference(formData.get("flowPreference"));
            usePreviousPlan = formData.get("usePreviousPlan") === "true";
            teacherDocSource = normalizeTeacherDocSource(formData.get("teacherDocSource"));
            currentPlan = (() => {
                const raw = formData.get("currentPlan") as string || "";
                return raw ? JSON.parse(raw) : undefined;
            })();
            previousPlan = (() => {
                const raw = formData.get("previousPlan") as string || "";
                return raw ? JSON.parse(raw) : undefined;
            })();
            apiKey = formData.get("apiKey") as string || "";
            apiUrl = formData.get("apiUrl") as string || "";
            model = formData.get("model") as string || "";

            if (!file) {
                return NextResponse.json({ error: "未收到文件" }, { status: 400 });
            }

            const arrayBuffer = await file.arrayBuffer();
            const buffer = Buffer.from(arrayBuffer);
            const fileName = file.name.toLowerCase();

            if (fileName.endsWith(".docx")) {
                teacherDocContent = await convertDocxToText(buffer);
            } else if (fileName.endsWith(".doc")) {
                const extractor = new WordExtractor();
                const extracted = await extractor.extract(buffer);
                teacherDocContent = extracted.getBody();
            } else {
                teacherDocContent = buffer.toString("utf-8");
            }
        } else {
            const payload = await request.json();
            trainingType = parseTrainingType(payload.trainingType);
            ({
                teacherDocContent = "",
                teacherDocName = "文档",
                planningFeedback = "",
                flowPreference = "auto",
                usePreviousPlan = false,
                currentPlan = undefined,
                previousPlan = undefined,
                teacherDocSource = "original",
                apiKey = "",
                apiUrl = "",
                model = "",
            } = payload);
            flowPreference = normalizeFlowPreference(flowPreference);
            teacherDocSource = normalizeTeacherDocSource(teacherDocSource);
        }

        if (!teacherDocContent.trim()) {
            return NextResponse.json({ error: "文档内容为空，请检查文件格式" }, { status: 400 });
        }

        teacherDocContent = withOralTrainingContext(teacherDocContent, trainingType);

        const apiConfig: ApiConfig & { model: string } = {
            apiKey: await resolveLlmApiKey(apiKey, request),
            baseUrl: apiUrl || process.env.LLM_BASE_URL || "",
            model: MODEL_NAME_MAPPING[model || ""] || model || process.env.LLM_MODEL || "deepseek-v4.1-flash-1017",
        };

        if (!apiConfig.baseUrl) {
            return NextResponse.json({ error: "未配置 LLM API" }, { status: 400 });
        }

        const result = await planTrainingScriptModules(teacherDocContent, apiConfig, {
            planningFeedback,
            flowPreference,
            usePreviousPlan,
            currentPlan,
            teacherDocSource,
            previousPlan,
        });
        const validation = validateTrainingScriptPlan(result.plan);

        return NextResponse.json({
            teacherDocName,
            plan: result.plan,
            validation,
            autofillApplied: result.autofillApplied,
            autofillFields: result.autofillFields,
            autofillTaskFields: result.autofillTaskFields,
            autofillModuleFields: result.autofillModuleFields,
        });
    } catch (error) {
        console.error("[training-generate/plan] 规划失败:", error);
        return NextResponse.json(
            { error: error instanceof Error ? error.message : "规划失败" },
            { status: 500 }
        );
    }
}
