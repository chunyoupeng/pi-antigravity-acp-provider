import {
	isModelType,
	type Api,
	type ApiStreamOptions,
	type AssistantMessageEventStream,
	type TranscriptContext,
	type Model,
	type Provider,
	type RefreshModelsContext,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";

import { hasAntigravityAuth } from "./acp/antigravity.js";
import { API_ID, CONTEXT_WINDOW, FALLBACK_MODELS, MAX_IMAGE_BYTES, MAX_IMAGE_DIMENSION, projectModels, PROVIDER_ID } from "./models.js";
import { AntigravityRuntime, MANAGED_AUTH_MARKER } from "./runtime.js";

/** Disable periodic background model refresh by default; stored catalogs stay valid until forced or schema changes. */
export const DEFAULT_MODEL_CATALOG_TTL_MS = 0;
/** Bumped when model projection changes (e.g. non-Gemini reasoning families) so
 * stale cached catalogs from older builds are re-discovered automatically. */
export const MODEL_CATALOG_SCHEMA_TAG = "antigravity-acp-v3";

function resolveModelCatalogTtlMs(): number {
	const raw = process.env.PI_ANTIGRAVITY_MODEL_CATALOG_TTL_MS?.trim();
	if (raw === undefined || raw === "") return DEFAULT_MODEL_CATALOG_TTL_MS;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MODEL_CATALOG_TTL_MS;
}

export interface AntigravityProviderBundle {
	provider: Provider<"antigravity-acp">;
	runtime: AntigravityRuntime;
}

export function createAntigravityProvider(
	runtime = new AntigravityRuntime(),
	catalogTtlMs = resolveModelCatalogTtlMs(),
): AntigravityProviderBundle {
	let models = [...FALLBACK_MODELS];
	const provider: Provider<"antigravity-acp"> = {
		id: PROVIDER_ID,
		name: "Google Antigravity (ACP)",
		auth: {
			oauth: {
				name: "Google Antigravity (ACP)",
				loginLabel: "Sign in with Google",
				async login(interaction) {
					interaction.notify({ type: "progress", message: "Starting Antigravity Google login…" });
					await runtime.loginGoogle(
						interaction.signal,
						(message) => interaction.notify({ type: "progress", message }),
						{
							showAuthorizationUrl(url, instructions) {
								interaction.notify({
									type: "info",
									message: instructions,
									links: [{ url, label: "Google authorization" }],
								});
							},
							promptForCallback: (signal) =>
								interaction.prompt({
									type: "manual_code",
									message: "Paste the final localhost callback URL (or authorization code):",
									placeholder: "http://127.0.0.1:PORT/?state=…&code=…",
									signal,
								}),
						},
					);
					return {
						type: "oauth",
						// Pi needs a durable credential record so the provider stays visible;
						// the actual OAuth tokens remain owned by Google Antigravity.
						refresh: MANAGED_AUTH_MARKER,
						access: MANAGED_AUTH_MARKER,
						expires: Number.MAX_SAFE_INTEGER,
					};
				},
				async refresh(credential) {
					return credential;
				},
				async toAuth() {
					return { apiKey: MANAGED_AUTH_MARKER };
				},
			},
			apiKey: {
				name: "Antigravity Gemini API key",
				async login(interaction) {
					const key = await interaction.prompt({
						type: "secret",
						message: "Gemini API key",
						placeholder: "AIza…",
					});
					if (!key.trim()) throw new Error("Gemini API key is required");
					interaction.notify({ type: "progress", message: "Verifying Gemini API key…" });
					await runtime.verifyApiKey(key.trim(), interaction.signal, (message) =>
						interaction.notify({ type: "progress", message }),
					);
					return { type: "api_key", key: key.trim() };
				},
				async check({ ctx, credential }) {
					if (credential?.key) return { type: "api_key", source: "Pi auth store" };
					if (await ctx.env("GEMINI_API_KEY")) return { type: "api_key", source: "GEMINI_API_KEY" };
					if (hasAntigravityAuth()) {
						return { type: "api_key", source: "Antigravity OAuth refresh token" };
					}
					return undefined;
				},
				async resolve({ ctx, credential }) {
					const key = credential?.key ?? (await ctx.env("GEMINI_API_KEY"));
					if (key) {
						return {
							auth: { apiKey: key },
							source: credential?.key ? "Pi auth store" : "GEMINI_API_KEY",
						};
					}
					if (hasAntigravityAuth()) {
						return { auth: { apiKey: MANAGED_AUTH_MARKER }, source: "Antigravity OAuth refresh token" };
					}
					return undefined;
				},
			},
		},
		getModels: () => models,
		async refreshModels(context: RefreshModelsContext) {
			let hasFreshStoredCatalog = false;
			if (context.stored) {
				const restored = context.stored.models
					.filter(
						(model): model is Model<typeof API_ID> =>
							isModelType(model, "chat") &&
							model.provider === PROVIDER_ID &&
							model.api === API_ID,
					)
					.map((model) => ({
						...model,
						contextWindow: Math.min(model.contextWindow, CONTEXT_WINDOW),
						inputLimits: {
							...model.inputLimits,
							images: {
								...model.inputLimits?.images,
								resize: {
									...model.inputLimits?.images?.resize,
									maxWidth: Math.min(
										model.inputLimits?.images?.resize?.maxWidth ?? MAX_IMAGE_DIMENSION,
										MAX_IMAGE_DIMENSION,
									),
									maxHeight: Math.min(
										model.inputLimits?.images?.resize?.maxHeight ?? MAX_IMAGE_DIMENSION,
										MAX_IMAGE_DIMENSION,
									),
									maxBytes: Math.min(
										model.inputLimits?.images?.resize?.maxBytes ?? MAX_IMAGE_BYTES,
										MAX_IMAGE_BYTES,
									),
								},
							},
						},
					}));
				if (restored.length > 0) {
					const published = await context.publish({
						update: () => {
							models = restored;
						},
					});
					if (!published) return;
					const checkedAt = context.stored.checkedAt;
					if (
						!context.force &&
						context.stored.etag === MODEL_CATALOG_SCHEMA_TAG &&
						typeof checkedAt === "number" &&
						checkedAt > 0 &&
						(catalogTtlMs <= 0 || Date.now() - checkedAt < catalogTtlMs)
					) {
						hasFreshStoredCatalog = true;
					}
				}
			}
			if (!context.allowNetwork) return;
			const key =
				context.credential?.type === "api_key"
					? context.credential.key
					: context.credential?.type === "oauth"
						? MANAGED_AUTH_MARKER
						: undefined;
			if (hasFreshStoredCatalog) return;
			let discovered;
			try {
				discovered = projectModels(await runtime.discoverModels(key, context.signal));
			} catch {
				// Startup refresh must not hide the conservative offline catalog when
				// authentication is absent, expired, or temporarily unavailable.
				return;
			}
			if (discovered.length === 0) return;
			await context.publish({
				persist: { models: discovered, checkedAt: Date.now(), etag: MODEL_CATALOG_SCHEMA_TAG },
				update: () => {
					models = discovered;
				},
			});
		},
		stream(model, context, options) {
			return stream(runtime, model, context, options);
		},
		streamSimple(model, context, options) {
			return stream(runtime, model, context, options);
		},
	};
	return { provider, runtime };
}

function stream(
	runtime: AntigravityRuntime,
	model: Model<"antigravity-acp">,
	context: TranscriptContext,
	options: ApiStreamOptions<"antigravity-acp"> | SimpleStreamOptions | undefined,
): AssistantMessageEventStream {
	return runtime.stream(model, context, options as SimpleStreamOptions | undefined).stream;
}

export const ANTIGRAVITY_ACP_API = "antigravity-acp" satisfies Api;
