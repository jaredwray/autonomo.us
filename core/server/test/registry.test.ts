import { describe, expect, it } from "vitest";
import { configFromEnv, DEFAULT_ANTHROPIC_MODELS } from "../src/config.js";
import {
	ProviderRegistry,
	providerFromConfig,
	registryFromConfig,
	UnknownProviderError,
} from "../src/providers/registry.js";

// Real providers via the production factory; resolve() never dials out, so a
// placeholder base URL is fine here.
function registryWith(names: string[]): ProviderRegistry {
	const registry = new ProviderRegistry();
	for (const name of names) {
		registry.register(
			providerFromConfig({
				kind: "openai-compatible",
				name,
				baseURL: "http://127.0.0.1:9/v1",
				models: [`${name}-model`],
			}),
		);
	}
	return registry;
}

describe("ProviderRegistry", () => {
	it("resolves provider/model ids on the first slash", () => {
		const registry = registryWith(["local"]);
		const resolved = registry.resolve("local/meta-llama/Llama-3.3-70B");
		expect(resolved.provider.name).toBe("local");
		expect(resolved.modelId).toBe("meta-llama/Llama-3.3-70B");
		expect(resolved.id).toBe("local/meta-llama/Llama-3.3-70B");
	});

	it("resolves bare model ids when a single provider is registered", () => {
		const registry = registryWith(["only"]);
		const resolved = registry.resolve("some-model");
		expect(resolved.provider.name).toBe("only");
		expect(resolved.modelId).toBe("some-model");
	});

	it("rejects bare model ids when multiple providers are registered", () => {
		const registry = registryWith(["a", "b"]);
		expect(() => registry.resolve("some-model")).toThrow(UnknownProviderError);
	});

	it("rejects unknown providers and empty model ids", () => {
		const registry = registryWith(["local"]);
		expect(() => registry.resolve("nope/model")).toThrow(UnknownProviderError);
		expect(() => registry.resolve("local/")).toThrow(UnknownProviderError);
	});

	it("lists routable models across providers", () => {
		const registry = registryWith(["a", "b"]);
		expect(registry.listModels()).toEqual([
			{ id: "a/a-model", provider: "a", model: "a-model" },
			{ id: "b/b-model", provider: "b", model: "b-model" },
		]);
	});
});

describe("configFromEnv + registryFromConfig", () => {
	it("registers Gemini and Grok using explicit model lists and key aliases", () => {
		const config = configFromEnv({
			GEMINI_API_KEY: "google-key",
			GEMINI_MODELS: "gemini-one, gemini-two",
			XAI_API_KEY: "xai-key",
			XAI_MODELS: "grok-one",
		});
		const registry = registryFromConfig(config);
		expect(registry.listModels().map((model) => model.id)).toEqual([
			"google/gemini-one",
			"google/gemini-two",
			"xai/grok-one",
		]);
		expect(registry.resolve("google/gemini-one").model.modelId).toBe(
			"gemini-one",
		);
		expect(registry.resolve("xai/grok-one").model.modelId).toBe("grok-one");
		expect(
			configFromEnv({ GOOGLE_GENERATIVE_AI_API_KEY: "alias-key" }).providers[0],
		).toMatchObject({
			kind: "google",
			apiKey: "alias-key",
			models: ["gemini-4-hydrogen"],
		});
	});
	it("registers anthropic and openai-compatible providers from env", () => {
		const config = configFromEnv({
			ANTHROPIC_API_KEY: "test-key",
			OPENAI_COMPAT_BASE_URL: "http://localhost:11434/v1",
			OPENAI_COMPAT_NAME: "ollama",
			OPENAI_COMPAT_MODELS: "llama3.3, qwen3",
		});
		expect(config.providers).toHaveLength(2);

		const registry = registryFromConfig(config);
		expect(registry.listProviders()).toEqual([
			{ name: "anthropic", kind: "anthropic" },
			{ name: "ollama", kind: "openai-compatible" },
		]);
		const ids = registry.listModels().map((m) => m.id);
		expect(ids).toContain("anthropic/claude-opus-5-5");
		expect(ids).toContain("ollama/llama3.3");
		expect(ids).toContain("ollama/qwen3");

		const resolved = registry.resolve("anthropic/claude-opus-5-5");
		expect(resolved.modelId).toBe("claude-opus-5-5");
	});

	it("defaults to the openai model catalog", () => {
		const config = configFromEnv({ OPENAI_API_KEY: "k" });
		expect(config.providers[0]).toMatchObject({
			kind: "openai",
			models: ["gpt-6.3-astra"],
		});
	});

	it("defaults to the groq model catalog", () => {
		const config = configFromEnv({ GROQ_API_KEY: "k" });
		expect(config.providers[0]).toMatchObject({
			kind: "groq",
			models: ["openai/gpt-oss-20b"],
		});
	});

	it("defaults to the xai model catalog", () => {
		const config = configFromEnv({ XAI_API_KEY: "k" });
		expect(config.providers[0]).toMatchObject({
			kind: "xai",
			models: ["grok-4.7"],
		});
	});

	it("defaults to the openrouter model catalog", () => {
		const config = configFromEnv({ OPENROUTER_API_KEY: "k" });
		expect(config.providers[0]).toMatchObject({
			kind: "openrouter",
			models: ["openai/gpt-6.3-astra"],
		});
	});

	it("defaults to the claude model catalog", () => {
		const config = configFromEnv({ ANTHROPIC_API_KEY: "k" });
		expect(config.providers[0]).toMatchObject({
			kind: "anthropic",
			models: DEFAULT_ANTHROPIC_MODELS,
		});
	});

	it("registers no providers and no database for an empty env", () => {
		const config = configFromEnv({});
		expect(config.providers).toEqual([]);
		expect(config.mongodbUrl).toBeUndefined();
	});

	it("reads the MongoDB URI used for tokens, settings, and telemetry", () => {
		const config = configFromEnv({
			MONGODB_URI:
				"mongodb://autonomous:autonomous@localhost:27017/autonomous?authSource=admin",
		});
		expect(config.mongodbUrl).toBe(
			"mongodb://autonomous:autonomous@localhost:27017/autonomous?authSource=admin",
		);
	});

	it("parses the failover policy from env with safe defaults", () => {
		expect(configFromEnv({}).failover).toEqual({
			enabled: false,
			targets: [],
			timeoutMs: 30000,
		});
		expect(
			configFromEnv({
				FAILOVER_ENABLED: "true",
				FAILOVER_TARGETS: "anthropic/claude-opus-4-8, local/llama3.3",
				FAILOVER_TIMEOUT_MS: "5000",
			}).failover,
		).toEqual({
			enabled: true,
			targets: ["anthropic/claude-opus-4-8", "local/llama3.3"],
			timeoutMs: 5000,
		});
		// 0 is a real setting (no timeout), not a missing value.
		expect(
			configFromEnv({ FAILOVER_TIMEOUT_MS: "0" }).failover?.timeoutMs,
		).toBe(0);
		expect(
			configFromEnv({ FAILOVER_TIMEOUT_MS: "not-a-number" }).failover
				?.timeoutMs,
		).toBe(30000);
		// Clamped to the PUT /v1/failover cap so it cannot overflow setTimeout.
		expect(
			configFromEnv({ FAILOVER_TIMEOUT_MS: "3000000000" }).failover?.timeoutMs,
		).toBe(600000);
	});

	it("parses cors origins from env with a dev-origin default", () => {
		expect(configFromEnv({}).corsOrigins).toEqual([
			"http://localhost:5173",
			"http://127.0.0.1:5173",
		]);
		expect(
			configFromEnv({ CORS_ORIGIN: "https://app.example.com, https://b.dev" })
				.corsOrigins,
		).toEqual(["https://app.example.com", "https://b.dev"]);
		expect(configFromEnv({ CORS_ORIGIN: "*" }).corsOrigins).toEqual(["*"]);
	});
});
