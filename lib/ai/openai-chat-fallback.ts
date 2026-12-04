import OpenAI from "openai"
import type Groq from "groq-sdk"

import { capVisionImagesInMessages, GROQ_VISION_MAX_IMAGES } from "@/lib/ai/groq-vision"
import { assertProviderCreditAvailable, noteProviderFailure } from "@/lib/ai/provider-credit-breaker"

export const OPENAI_TEXT_FALLBACK_MODEL =
  process.env.OPENAI_FALLBACK_MODEL?.trim() || "gpt-4o-mini"
export const OPENAI_VISION_FALLBACK_MODEL =
  process.env.OPENAI_VISION_FALLBACK_MODEL?.trim() || "gpt-4o-mini"

function getOpenAIClient(): OpenAI | null {
  const key = process.env.OPENAI_API_KEY?.trim()
  if (!key) return null
  return new OpenAI({ apiKey: key })
}

/** Hard cap so InstantScan never hangs past Vercel/route maxDuration. */
export const OPENAI_CHAT_TIMEOUT_MS = 45_000

export type OpenAiChatOptions = {
  messages: Groq.Chat.Completions.ChatCompletionMessageParam[]
  model?: string
  temperature?: number
  max_tokens?: number
  response_format?: { type: "json_object" }
  vision?: boolean
  /** Override default OPENAI_CHAT_TIMEOUT_MS */
  timeoutMs?: number
}

export function hasOpenAiFallback(): boolean {
  return Boolean(process.env.OPENAI_API_KEY?.trim())
}

export async function openaiChatText(options: OpenAiChatOptions): Promise<string | null> {
  const client = getOpenAIClient()
  if (!client) return null
  // Account out of credit: fail at once, without a network call (see provider-credit-breaker.ts).
  assertProviderCreditAvailable("openai")

  const useVision =
    options.vision ||
    options.model?.includes("llama-4-scout") ||
    options.model?.includes("qwen/qwen3") ||
    /gpt-4o|gpt-4\.1|^o[34]/i.test(options.model ?? "")
  const messages = useVision
    ? capVisionImagesInMessages(options.messages, GROQ_VISION_MAX_IMAGES)
    : options.messages

  const primaryModel =
    options.model &&
    !options.model.startsWith("llama") &&
    !options.model.startsWith("meta-llama") &&
    !options.model.startsWith("qwen/")
      ? options.model
      : useVision
        ? OPENAI_VISION_FALLBACK_MODEL
        : OPENAI_TEXT_FALLBACK_MODEL

  const timeoutMs = options.timeoutMs ?? OPENAI_CHAT_TIMEOUT_MS
  const request = (model: string) =>
    client.chat.completions.create(
      {
        model,
        messages: messages as OpenAI.Chat.Completions.ChatCompletionMessageParam[],
        temperature: options.temperature ?? 0.2,
        max_tokens: options.max_tokens,
        response_format: options.response_format,
      },
      { timeout: timeoutMs, maxRetries: 1 }
    )

  try {
    const completion = await request(primaryModel)
    return completion.choices[0]?.message?.content?.trim() ?? null
  } catch (err) {
    // No credit left: the fallback model is billed to the same account — retrying it cannot succeed.
    const exhausted = noteProviderFailure("openai", err)
    if (exhausted) throw exhausted
    const fallback = useVision ? OPENAI_VISION_FALLBACK_MODEL : OPENAI_TEXT_FALLBACK_MODEL
    if (primaryModel === fallback) throw err
    console.log("[openai-chat-fallback]", {
      result: "model_retry",
      primaryModel,
      fallback,
      error: err instanceof Error ? err.message : String(err),
    })
    try {
      const completion = await request(fallback)
      return completion.choices[0]?.message?.content?.trim() ?? null
    } catch (fallbackErr) {
      throw noteProviderFailure("openai", fallbackErr) ?? fallbackErr
    }
  }
}
