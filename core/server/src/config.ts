import type { FailoverPolicy, ManagedProvider } from "@autonomo.us/common";
import {
	DEFAULT_FAILOVER_POLICY,
	MAX_FAILOVER_TIMEOUT_MS,
} from "./failover.js";
import { validTimeZone } from "./synapse/time.js";
import type { VideoConfig } from "./video/types.js";
import type { ProxyConfig } from "./web/types.js";

export type AnthropicProviderConfig = {
	kind: "anthropic";
	/** Registry name used as the model id prefix, e.g. `anthropic/claude-opus-5-5`. */
	name: string;
	apiKey?: string;
	baseURL?: string;
	models: string[];
};

export type OpenAICompatibleProviderConfig = {
	kind: "openai-compatible";
	name: string;
	/** Base URL of any OpenAI-compatible server (Ollama, LM Studio, vLLM, llama.cpp). */
	baseURL: string;
	apiKey?: string;
	models: string[];
};

export type ProviderConfig =
	| AnthropicProviderConfig
	| CloudProviderConfig
	| OpenAICompatibleProviderConfig;

export type CloudProviderConfig = {
	kind: Exclude<ManagedProvider, "anthropic">;
	name: string;
	apiKey?: string;
	baseURL?: string;
	accountId?: string;
	models: string[];
};

export type ApiConfig = {
	providers: ProviderConfig[];
	/** Initial failover policy; runtime-mutable via PUT /v1/failover. */
	failover?: FailoverPolicy;
	/** When set, tokens, routing, provider settings, and telemetry persist here. */
	mongodbUrl?: string;
	/** While first-run setup is pending, creating the first owner requires this secret. */
	setupToken?: string;
	/**
	 * Browser origins allowed by CORS. `["*"]` allows any origin. The default
	 * covers the Vite dev dashboard; the gateway holds provider keys, so
	 * arbitrary web pages must not be able to call it.
	 */
	corsOrigins: string[];
	/** IANA time zone for Synapse's "today" (templates, daily notes, log). Default UTC. */
	synapseTimeZone?: string;
	/**
	 * The address apps reach the gateway at, e.g. `https://gateway.example.com`.
	 * OAuth sign-in names it; unset, it is taken from each request.
	 */
	publicUrl?: string;
	/** Where the dashboard is served when that is not the gateway's own address. */
	dashboardUrl?: string;
	/** Web access for agents: proxies from the environment, and the off switch. */
	web?: WebConfig;
	/** Video generation: provider connections from the environment, and the off switch. */
	video?: VideoGatewayConfig;
};

export type VideoGatewayConfig = {
	/** `VIDEO_DISABLED`: no workspace can make videos, and the tools are not served. */
	disabled: boolean;
	/** Video connections from the environment, for the default workspace. */
	connections: VideoConfig[];
};

export type WebConfig = {
	/** `WEB_FETCH_DISABLED`: no workspace can fetch pages. */
	disabled: boolean;
	/** Proxy connections from the environment, for the default workspace. */
	proxies: ProxyConfig[];
};

export const DEFAULT_CORS_ORIGINS = [
	"http://localhost:5173",
	"http://127.0.0.1:5173",
];

export const DEFAULT_ANTHROPIC_MODELS = [
	"claude-opus-5-5",
	"claude-sonnet-5-5",
	"claude-haiku-5-5",
];

function parseModels(value: string | undefined, fallback: string[]): string[] {
	if (!value) return fallback;
	return value
		.split(",")
		.map((model) => model.trim())
		.filter((model) => model.length > 0);
}

/** An `http(s)` address without a trailing slash, or undefined when unset. */
function webAddress(name: string, value: string | undefined) {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	let url: URL | undefined;
	try {
		url = new URL(trimmed);
	} catch {}
	if (
		!url ||
		!["http:", "https:"].includes(url.protocol) ||
		url.search ||
		url.hash
	)
		throw new Error(
			`${name} must be an address such as "https://gateway.example.com", not "${trimmed}".`,
		);
	return url.href.replace(/\/+$/, "");
}

/**
 * Builds the gateway configuration from environment variables.
 *
 * - `ANTHROPIC_API_KEY` (or `ANTHROPIC_BASE_URL`) registers the `anthropic` provider.
 *   `ANTHROPIC_MODELS` overrides the advertised model list.
 * - `OPENAI_COMPAT_BASE_URL` registers an OpenAI-compatible provider (Ollama,
 *   LM Studio, vLLM, ...). `OPENAI_COMPAT_NAME` (default `local`),
 *   `OPENAI_COMPAT_API_KEY`, and `OPENAI_COMPAT_MODELS` refine it.
 * - `MONGODB_URI` persists team accounts, tokens, routing, provider settings, and telemetry.
 * - `SETUP_TOKEN` is required for setup. Once it completes setup it grants
 *   nothing; a new value reopens setup to recover the gateway.
 * - `FAILOVER_ENABLED`, `FAILOVER_TARGETS` (comma-separated `provider/model`
 *   ids), and `FAILOVER_TIMEOUT_MS` seed the failover policy, which stays
 *   runtime-configurable via PUT /v1/failover and the dashboard.
 * - `SYNAPSE_TIME_ZONE` (IANA name, default `UTC`) decides "today" in Synapse.
 * - `PUBLIC_URL` is the address apps reach the gateway at, for OAuth sign-in
 *   to the MCP endpoint; unset, each request's own address is used.
 *   `DASHBOARD_URL` is where people approve a sign-in when the dashboard is
 *   served somewhere else.
 */
export function configFromEnv(
	env: Record<string, string | undefined> = process.env,
): ApiConfig {
	const providers: ProviderConfig[] = [];

	if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_BASE_URL) {
		providers.push({
			kind: "anthropic",
			name: "anthropic",
			apiKey: env.ANTHROPIC_API_KEY,
			baseURL: env.ANTHROPIC_BASE_URL,
			models: parseModels(env.ANTHROPIC_MODELS, DEFAULT_ANTHROPIC_MODELS),
		});
	}

	if (env.OPENAI_COMPAT_BASE_URL) {
		providers.push({
			kind: "openai-compatible",
			name: env.OPENAI_COMPAT_NAME || "local",
			baseURL: env.OPENAI_COMPAT_BASE_URL,
			apiKey: env.OPENAI_COMPAT_API_KEY,
			models: parseModels(env.OPENAI_COMPAT_MODELS, []),
		});
	}

	const googleKey = env.GEMINI_API_KEY || env.GOOGLE_GENERATIVE_AI_API_KEY;
	if (googleKey || env.GOOGLE_BASE_URL) {
		providers.push({
			kind: "google",
			name: "google",
			apiKey: googleKey,
			baseURL: env.GOOGLE_BASE_URL,
			models: parseModels(env.GEMINI_MODELS, ["gemini-4-hydrogen"]),
		});
	}
	if (env.XAI_API_KEY || env.XAI_BASE_URL) {
		providers.push({
			kind: "xai",
			name: "xai",
			apiKey: env.XAI_API_KEY,
			baseURL: env.XAI_BASE_URL,
			models: parseModels(env.XAI_MODELS, ["grok-4.7"]),
		});
	}

	const services = [
		["openai", "OPENAI", "gpt-6.3-astra"],
		["groq", "GROQ", "llama-3.1-8b-instant"],
		["mistral", "MISTRAL", "mistral-large-latest"],
		["deepseek", "DEEPSEEK", "deepseek-flash"],
		["openrouter", "OPENROUTER", "openai/gpt-6.3-astra"],
		["typesafe", "TYPESAFE", "jev-latest"],
	] as const;
	for (const [kind, prefix, model] of services) {
		if (env[`${prefix}_API_KEY`] || env[`${prefix}_BASE_URL`]) {
			providers.push({
				kind,
				name: kind,
				apiKey: env[`${prefix}_API_KEY`],
				baseURL: env[`${prefix}_BASE_URL`],
				models: parseModels(env[`${prefix}_MODELS`], [model]),
			});
		}
	}
	if (env.CLOUDFLARE_API_TOKEN || env.CLOUDFLARE_BASE_URL) {
		if (
			!env.CLOUDFLARE_BASE_URL &&
			!/^[a-fA-F0-9]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID ?? "")
		) {
			throw new Error(
				"CLOUDFLARE_ACCOUNT_ID must be a 32-character hexadecimal account ID.",
			);
		}
		providers.push({
			kind: "cloudflare",
			name: "cloudflare",
			apiKey: env.CLOUDFLARE_API_TOKEN,
			accountId: env.CLOUDFLARE_ACCOUNT_ID,
			baseURL: env.CLOUDFLARE_BASE_URL,
			models: parseModels(env.CLOUDFLARE_MODELS, [
				"@cf/meta/llama-3.3-70b-instruct-fp8-fast",
			]),
		});
	}

	const proxies: ProxyConfig[] = [];
	if (env.ZENROWS_API_KEY || env.ZENROWS_BASE_URL)
		proxies.push({
			name: "zenrows",
			kind: "zenrows",
			apiKey: env.ZENROWS_API_KEY,
			baseUrl: env.ZENROWS_BASE_URL,
			enabled: true,
			monthlyRequestCap: null,
		});
	if (env.CLOUDFLARE_BROWSER_API_TOKEN || env.CLOUDFLARE_BROWSER_BASE_URL) {
		if (
			!env.CLOUDFLARE_BROWSER_BASE_URL &&
			!/^[a-fA-F0-9]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID ?? "")
		)
			throw new Error(
				"CLOUDFLARE_BROWSER_API_TOKEN needs CLOUDFLARE_ACCOUNT_ID, a 32-character hexadecimal account ID.",
			);
		proxies.push({
			name: "cloudflare-browser",
			kind: "cloudflare-browser",
			apiKey: env.CLOUDFLARE_BROWSER_API_TOKEN,
			accountId: env.CLOUDFLARE_ACCOUNT_ID,
			baseUrl: env.CLOUDFLARE_BROWSER_BASE_URL,
			enabled: true,
			monthlyRequestCap: null,
		});
	}
	if (env.BRIGHTDATA_API_KEY || env.BRIGHTDATA_BASE_URL) {
		if (!env.BRIGHTDATA_ZONE)
			throw new Error(
				"BRIGHTDATA_API_KEY needs BRIGHTDATA_ZONE, the name of a Web Unlocker zone.",
			);
		const price = env.BRIGHTDATA_PRICE_PER_1000
			? Number(env.BRIGHTDATA_PRICE_PER_1000)
			: undefined;
		if (price !== undefined && !(Number.isFinite(price) && price >= 0))
			throw new Error(
				"BRIGHTDATA_PRICE_PER_1000 is a price in dollars, such as 1.5.",
			);
		proxies.push({
			name: "brightdata",
			kind: "brightdata",
			apiKey: env.BRIGHTDATA_API_KEY,
			zone: env.BRIGHTDATA_ZONE,
			baseUrl: env.BRIGHTDATA_BASE_URL,
			...(price !== undefined ? { pricePer1000Usd: price } : {}),
			enabled: true,
			monthlyRequestCap: null,
		});
	}

	// Video keys are their own variables: a chat key must not start paid video.
	const videoConnections: VideoConfig[] = [];
	if (env.GOOGLE_VIDEO_API_KEY || env.GOOGLE_VIDEO_BASE_URL)
		videoConnections.push({
			name: "google-video",
			kind: "google",
			apiKey: env.GOOGLE_VIDEO_API_KEY,
			baseUrl: env.GOOGLE_VIDEO_BASE_URL,
			enabled: true,
		});
	const runwayKey = env.RUNWAY_API_KEY || env.RUNWAYML_API_SECRET;
	if (runwayKey || env.RUNWAY_BASE_URL)
		videoConnections.push({
			name: "runway",
			kind: "runway",
			apiKey: runwayKey,
			baseUrl: env.RUNWAY_BASE_URL,
			enabled: true,
		});
	const lumaKey = env.LUMA_API_KEY || env.LUMA_AGENTS_API_KEY;
	if (lumaKey || env.LUMA_BASE_URL) {
		const credit = env.LUMA_CREDIT_PRICE_USD
			? Number(env.LUMA_CREDIT_PRICE_USD)
			: undefined;
		if (
			credit !== undefined &&
			!(Number.isFinite(credit) && credit >= 0 && credit <= 10)
		)
			throw new Error(
				"LUMA_CREDIT_PRICE_USD is what one Luma credit costs in dollars, from 0 to 10, such as 0.01.",
			);
		videoConnections.push({
			name: "luma",
			kind: "luma",
			apiKey: lumaKey,
			baseUrl: env.LUMA_BASE_URL,
			...(credit !== undefined ? { creditPriceUsd: credit } : {}),
			enabled: true,
		});
	}

	const corsOrigins = env.CORS_ORIGIN
		? env.CORS_ORIGIN.split(",")
				.map((origin) => origin.trim())
				.filter((origin) => origin.length > 0)
		: DEFAULT_CORS_ORIGINS;

	// FAILOVER_TIMEOUT_MS=0 is valid ("no timeout"), so 0 must not fall
	// through to the default the way `Number(...) || fallback` would. Oversized
	// values are clamped to the same cap PUT /v1/failover enforces.
	const failoverTimeout = env.FAILOVER_TIMEOUT_MS
		? Number(env.FAILOVER_TIMEOUT_MS)
		: Number.NaN;
	const failover: FailoverPolicy = {
		enabled: env.FAILOVER_ENABLED === "true" || env.FAILOVER_ENABLED === "1",
		targets: parseModels(env.FAILOVER_TARGETS, []),
		timeoutMs:
			Number.isFinite(failoverTimeout) && failoverTimeout >= 0
				? Math.min(failoverTimeout, MAX_FAILOVER_TIMEOUT_MS)
				: DEFAULT_FAILOVER_POLICY.timeoutMs,
	};

	const synapseTimeZone = env.SYNAPSE_TIME_ZONE?.trim() || "UTC";
	if (!validTimeZone(synapseTimeZone))
		throw new Error(
			`SYNAPSE_TIME_ZONE must be an IANA time zone such as "Europe/Berlin", not "${synapseTimeZone}".`,
		);

	return {
		providers,
		failover,
		mongodbUrl: env.MONGODB_URI,
		setupToken: env.SETUP_TOKEN || undefined,
		corsOrigins,
		synapseTimeZone,
		publicUrl: webAddress("PUBLIC_URL", env.PUBLIC_URL),
		dashboardUrl: webAddress("DASHBOARD_URL", env.DASHBOARD_URL),
		web: {
			disabled:
				env.WEB_FETCH_DISABLED === "true" || env.WEB_FETCH_DISABLED === "1",
			proxies,
		},
		video: {
			disabled: env.VIDEO_DISABLED === "true" || env.VIDEO_DISABLED === "1",
			connections: videoConnections,
		},
	};
}
