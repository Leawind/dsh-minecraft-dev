/**
 * Delivering a screenshot to the model through the harness's attachment seam.
 *
 * A tool that only returns a path is unreadable to the model: the picture has
 * to be committed as a durable image attachment and its image block placed in
 * the tool result, beside the summary text. This module owns that gate and
 * commit; the `mc_run` renderer owns the visible block.
 */

import path from 'node:path'
import { serviceOf } from './services.ts'

/** Image media types an attachment store accepts for a screenshot. */
export type ShotMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/** The image facts carried in `mc_run shot`'s canonical output. */
export interface ShotAttachment {
	attachment_id: string
	media_type: ShotMediaType
	bytes: number
	width: number
	height: number
	/** Present when attachment normalization reduced the captured image. */
	original_width?: number
	original_height?: number
}

interface StoredImageRef {
	attachmentId: string
	mediaType: ShotMediaType
	bytes: number
	width: number
	height: number
	name?: string
	originalDimensions?: { width: number; height: number }
}

interface ImageStore {
	saveImage(input: { data: Uint8Array; mediaType: ShotMediaType; name?: string }): Promise<StoredImageRef>
}

interface ImageModelInfo {
	inputModalities?: readonly string[]
}

interface ImageRouteService {
	resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<ImageModelInfo>
}

/** What has to be true before a capture can reach the model. */
export interface ShotImageDelivery {
	attachments: ImageStore
}

/**
 * Resolve the current model route and refuse a route that cannot inspect
 * images before the capture runs. This mirrors the harness's own image tools:
 * an image result for a text-only route would fail at the provider instead.
 */
export async function prepareShotImage(
	ctx: unknown,
	exec: { signal: AbortSignal; agent?: unknown },
): Promise<ShotImageDelivery> {
	const attachments = serviceOf<ImageStore>(ctx, 'attachments')
	if (attachments === undefined) {
		throw new Error('cannot deliver the screenshot: no attachment service is mounted')
	}
	const llm = serviceOf<ImageRouteService>(ctx, 'llm')
	const route = routeOf(exec.agent)
	if (llm === undefined || route.provider === undefined || route.model === undefined) {
		throw new Error('cannot deliver the screenshot: the current model route could not be resolved')
	}
	const info = await llm.resolveModelInfo(route.provider, route.model, exec.signal)
	if (info.inputModalities === undefined || !info.inputModalities.includes('image')) {
		throw new Error(
			`cannot deliver the screenshot: model "${route.model}" does not declare image input; switch to an image-capable model`,
		)
	}
	return { attachments }
}

/** Commit one captured PNG as a durable attachment for the model's image block. */
export async function attachShotImage(
	delivery: ShotImageDelivery,
	data: Uint8Array,
	filePath: string,
): Promise<ShotAttachment> {
	let ref: StoredImageRef
	try {
		ref = await delivery.attachments.saveImage({ data, mediaType: 'image/png', name: path.basename(filePath) })
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error)
		throw new Error(`cannot attach screenshot ${filePath}: ${detail}`, { cause: error })
	}
	return {
		attachment_id: ref.attachmentId,
		media_type: ref.mediaType,
		bytes: ref.bytes,
		width: ref.width,
		height: ref.height,
		...(ref.originalDimensions === undefined
			? {}
			: { original_width: ref.originalDimensions.width, original_height: ref.originalDimensions.height }),
	}
}

/** The provider and model of the calling agent, from the latest routed header or its options. */
function routeOf(agent: unknown): { provider?: string; model?: string } {
	const value = agent as
		| {
				options?: { provider?: string; model?: string }
				session?: { requestHeader?: () => { config?: { provider?: string; model?: string } } | undefined }
		  }
		| undefined
	const routed = value?.session?.requestHeader?.()?.config
	return {
		provider: routed?.provider ?? value?.options?.provider,
		model: routed?.model ?? value?.options?.model,
	}
}
