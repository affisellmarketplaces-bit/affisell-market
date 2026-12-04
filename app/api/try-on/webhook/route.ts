import * as Sentry from "@sentry/nextjs"
import { isAllowedTryOnOutputUrl, verifyStandardWebhook } from "@/lib/try-on/replicate-webhook-verify"
import { NextResponse } from "next/server"

import {
  deleteSelfieBlob,
  extractOutputUrl,
} from "@/lib/try-on/cloth2body-api.server"
import { finalizeTryOnJobWithOutput } from "@/lib/try-on/try-on-service.server"
import { prisma } from "@/lib/prisma"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

type ReplicateWebhookBody = {
  id?: string
  status?: string
  output?: unknown
  error?: string | null
}

export async function POST(req: Request) {
  return Sentry.withScope(async (scope) => {
    scope.setTag("feature", "tryon")
    scope.setTag("model", "idm-vton")

    // Signed by Replicate (Standard Webhooks) or refused. Nothing is lost on a refusal: the buyer's page polls
    // GET /api/try-on?jobId=, which reads the prediction from Replicate's API itself (lib/try-on/replicate-webhook-verify.ts).
    const rawBody = await req.text()
    const verdict = verifyStandardWebhook({
      secret: process.env.REPLICATE_WEBHOOK_SECRET,
      webhookId: req.headers.get("webhook-id"),
      timestamp: req.headers.get("webhook-timestamp"),
      signatureHeader: req.headers.get("webhook-signature"),
      rawBody,
    })
    if (!verdict.ok) {
      console.warn("[try-on]", { result: "webhook_refused", reason: verdict.reason })
      // no_secret / bad_secret = our configuration, not the sender: 202 so Replicate stops retrying; polling finishes.
      if (verdict.reason === "no_secret" || verdict.reason === "bad_secret") {
        return NextResponse.json({ ok: true, ignored: "webhook_not_configured" }, { status: 202 })
      }
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    let body: ReplicateWebhookBody
    try {
      body = JSON.parse(rawBody) as ReplicateWebhookBody
    } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
    }

    const predictionId = body.id?.trim()
    if (!predictionId) {
      return NextResponse.json({ error: "Missing prediction id" }, { status: 400 })
    }

    const job = await prisma.tryOnJob.findUnique({
      where: { replicatePredictionId: predictionId },
    })
    if (!job) {
      console.warn("[try-on]", { result: "webhook_unknown_job", predictionId })
      return NextResponse.json({ ok: true, ignored: true })
    }

    if (job.status === "DONE" || job.status === "FAILED") {
      await deleteSelfieBlob(job.inputUrl).catch(() => undefined)
      return NextResponse.json({ ok: true, idempotent: true })
    }

    const latencyMs =
      job.createdAt != null ? Date.now() - job.createdAt.getTime() : null

    if (body.status === "succeeded") {
      const extracted = extractOutputUrl(body.output)
      // Even a signed body only gets a Replicate-hosted file fetched and re-hosted (no SSRF, no foreign content).
      if (extracted && !isAllowedTryOnOutputUrl(extracted)) {
        // Job left untouched: polling reads the real prediction from Replicate's API and finishes it.
        console.warn("[try-on]", { result: "webhook_output_host_refused", jobId: job.id })
        return NextResponse.json({ ok: true, ignored: "output_host" }, { status: 202 })
      }
      const outputUrl = extracted
      if (!outputUrl) {
        await finalizeTryOnJobWithOutput({
          jobId: job.id,
          outputUrl: "",
          latencyMs,
          failed: true,
          errorMessage: "Webhook succeeded without output URL",
        })
      } else {
        await finalizeTryOnJobWithOutput({
          jobId: job.id,
          outputUrl,
          latencyMs,
        })
      }

      await deleteSelfieBlob(job.inputUrl)
      console.log("[try-on]", { result: "webhook_done", jobId: job.id, predictionId, latencyMs })
      return NextResponse.json({ ok: true })
    }

    if (body.status === "failed" || body.status === "canceled") {
      const errMsg =
        typeof body.error === "string" ? body.error : "Replicate prediction failed"

      await finalizeTryOnJobWithOutput({
        jobId: job.id,
        outputUrl: "",
        latencyMs,
        failed: true,
        errorMessage: errMsg,
      })

      await deleteSelfieBlob(job.inputUrl)
      console.log("[try-on]", { result: "webhook_failed", jobId: job.id, predictionId, errMsg })
      return NextResponse.json({ ok: true })
    }

    return NextResponse.json({ ok: true, status: body.status ?? "processing" })
  })
}
