import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
	DurableObject: class {
		constructor(
			public ctx: unknown,
			public env: unknown,
		) {}
	},
}));

import Fastify from "fastify";
import { containerEnvironment } from "../src/container-environment.js";
import worker, { GatewayContainer } from "../src/container-worker.js";
import { registerMaintenanceRoutes } from "../src/maintenance-control.js";
import {
	MAINTENANCE_PATHS,
	PUBLIC_INGRESS_HEADER,
} from "../src/maintenance-protocol.js";

const bindings = {
	MONGODB_URI: "mongodb://synthetic.invalid/test",
	PUBLIC_URL: "https://work.autonomo.us",
	CONTAINER_CONTROL_TOKEN: "test-only-".repeat(8),
};
function fixture() {
	let info: unknown;
	const app = { fetch: vi.fn(async () => new Response("ok")) };
	const control = {
		fetch: vi.fn(async () => new Response(null, { status: 204 })),
	};
	const container = {
		running: false,
		images: { base: "registry/image@sha256:new" },
		start: vi.fn((options) => {
			container.running = true;
			info = options;
		}),
		inspect: vi.fn(async () => info),
		signal: vi.fn(() => {
			container.running = false;
		}),
		monitor: vi.fn(async () => {}),
		destroy: vi.fn(async () => {
			container.running = false;
		}),
		setInactivityTimeout: vi.fn(async () => {}),
		getTcpPort: vi.fn((port: number) => {
			expect(port).toBe(3000);
			return {
				fetch: (input: string | Request, init?: RequestInit) =>
					typeof input === "string"
						? control.fetch(input, init)
						: app.fetch(input),
			};
		}),
	};
	const ctx = {
		container,
		storage: {
			getAlarm: vi.fn(async () => null),
			setAlarm: vi.fn(async () => {}),
		},
		blockConcurrencyWhile: vi.fn((fn) => fn()),
	};
	const instance = new GatewayContainer(ctx as never, bindings as never);
	return { container, app, control, ctx, instance };
}
afterEach(() => vi.useRealTimers());
describe("Container deployment boundary", () => {
	it("fails closed without persistent storage, HTTPS origin or control credentials", () => {
		for (const name of Object.keys(bindings))
			expect(() => containerEnvironment({ ...bindings, [name]: "" })).toThrow();
		expect(() =>
			containerEnvironment({
				...bindings,
				PUBLIC_URL: "http://work.autonomo.us",
			}),
		).toThrow();
		const env = containerEnvironment({
			...bindings,
			CLOUDFLARE_API_TOKEN: "runtime-workers-ai-key",
			DEPLOYMENT_API_TOKEN: "excluded",
			UNRELATED_SECRET: "excluded",
			OPENAI_API_KEY: "synthetic-provider",
		});
		expect(env.CLOUDFLARE_API_TOKEN).toBe("runtime-workers-ai-key");
		expect(env.DEPLOYMENT_API_TOKEN).toBeUndefined();
		expect(env.UNRELATED_SECRET).toBeUndefined();
		expect(env.OPENAI_API_KEY).toBe("synthetic-provider");
	});
	it("shares cold startup and forwards exact API body, cookies and auth with a fixed HTTPS origin", async () => {
		const f = fixture();
		const request = new Request("https://work.autonomo.us/oauth/token?x=1", {
			method: "POST",
			body: "exact=bytes",
			headers: {
				authorization: "Bearer synthetic",
				cookie: "session=synthetic",
				"x-forwarded-host": "evil.invalid",
			},
		});
		await Promise.all([
			f.instance.fetch(request),
			f.instance.fetch(new Request("https://work.autonomo.us/health")),
		]);
		expect(f.container.start).toHaveBeenCalledTimes(1);
		expect(f.container.start).toHaveBeenCalledWith(
			expect.objectContaining({
				enableInternet: true,
				instance: "lite",
				env: expect.objectContaining({ CONTAINER_MODE: "true" }),
			}),
		);
		const sent = f.app.fetch.mock.calls
			.map(([request]) => request as unknown as Request)
			.find((request) => request.method === "POST");
		expect(sent).toBeDefined();
		if (!sent) throw new Error("Missing forwarded POST");
		expect(sent.url).toBe("http://container/oauth/token?x=1");
		expect(await sent.text()).toBe("exact=bytes");
		expect(sent.headers.get("authorization")).toBe("Bearer synthetic");
		expect(sent.headers.get("cookie")).toBe("session=synthetic");
		expect(sent.headers.has("x-forwarded-host")).toBe(false);
		expect(sent.headers.get(PUBLIC_INGRESS_HEADER)).toBe("1");
	});
	it("wakes a stopped container on cron with no incoming user requests", async () => {
		const f = fixture();
		const env = { GATEWAY: { getByName: vi.fn(() => f.instance) } };
		await worker.scheduled({} as never, env as never);
		expect(f.container.start).toHaveBeenCalledTimes(1);
		expect(f.control.fetch).toHaveBeenLastCalledWith(
			`http://container${MAINTENANCE_PATHS.sweep}`,
			expect.objectContaining({ method: "POST" }),
		);
		f.container.running = false;
		await worker.scheduled({} as never, env as never);
		expect(f.container.start).toHaveBeenCalledTimes(2);
		expect(f.app.fetch).not.toHaveBeenCalled();
	});
	it("keeps an alarm invocation pending through a 90-second background run", async () => {
		vi.useFakeTimers();
		const f = fixture();
		f.container.running = true;
		let finish!: () => void;
		f.control.fetch.mockImplementation(async (url: string) => {
			if (url.endsWith("/drain"))
				await new Promise<void>((resolve) => {
					finish = resolve;
				});
			return new Response(null, { status: 204 });
		});
		let settled = false;
		const alarm = f.instance.alarm().then(() => {
			settled = true;
		});
		await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
		await vi.advanceTimersByTimeAsync(90_000);
		expect(settled).toBe(false);
		finish();
		await alarm;
		expect(settled).toBe(true);
	});
	it("arms a drain before forwarding and re-arms after a slow response", async () => {
		const f = fixture();
		f.app.fetch.mockImplementation(async () => {
			expect(f.ctx.storage.setAlarm).toHaveBeenCalledTimes(1);
			// The first alarm could already have fired while this request was running.
			return new Response("ok");
		});
		await f.instance.fetch(
			new Request("https://work.autonomo.us/mcp", { method: "POST" }),
		);
		expect(f.ctx.storage.setAlarm).toHaveBeenCalledTimes(2);
	});
	it("does not arm background work from public health requests or scan queues in request alarms", async () => {
		const f = fixture();
		await f.instance.fetch(new Request("https://work.autonomo.us/healthz"));
		expect(f.ctx.storage.setAlarm).not.toHaveBeenCalled();
		await f.instance.alarm();
		expect(f.control.fetch).toHaveBeenLastCalledWith(
			`http://container${MAINTENANCE_PATHS.drain}`,
			expect.objectContaining({ method: "POST" }),
		);
		expect(
			f.control.fetch.mock.calls.some(
				([url]) => url === `http://container${MAINTENANCE_PATHS.sweep}`,
			),
		).toBe(false);
	});
	it("preserves an already committed response when the post-response alarm write fails", async () => {
		const f = fixture();
		f.ctx.storage.setAlarm
			.mockResolvedValueOnce(undefined)
			.mockRejectedValueOnce(new Error("synthetic storage failure"));
		f.app.fetch.mockResolvedValue(new Response("committed", { status: 201 }));
		const response = await f.instance.fetch(
			new Request("https://work.autonomo.us/v1/messages", {
				method: "POST",
				body: "synthetic",
			}),
		);
		expect(response.status).toBe(201);
		expect(await response.text()).toBe("committed");
		expect(f.app.fetch).toHaveBeenCalledTimes(1);
	});
	it("updates the selected image and changed secrets after DO eviction", async () => {
		const f = fixture();
		await f.instance.sweep();
		f.container.images.base = "registry/image@sha256:next";
		await new GatewayContainer(f.ctx as never, bindings as never).sweep();
		expect(f.container.signal).toHaveBeenCalledWith(15);
		expect(f.container.start).toHaveBeenCalledTimes(2);
		await new GatewayContainer(
			f.ctx as never,
			{ ...bindings, SETUP_TOKEN: "changed-synthetic" } as never,
		).sweep();
		expect(f.container.start).toHaveBeenCalledTimes(3);
	});
	it("does not retry a failed application POST or leak its exception", async () => {
		const f = fixture();
		f.app.fetch.mockRejectedValue(new Error("sensitive internal failure"));
		const env = { GATEWAY: { getByName: () => f.instance } };
		const response = await worker.fetch(
			new Request("https://work.autonomo.us/mcp", {
				method: "POST",
				body: "{}",
			}),
			env as never,
		);
		expect(response.status).toBe(503);
		expect(await response.text()).not.toContain("sensitive");
		expect(f.app.fetch).toHaveBeenCalledTimes(1);
	});
	it("reports scheduled failure and retries on a later tick", async () => {
		const f = fixture();
		const env = { GATEWAY: { getByName: () => f.instance } };
		f.control.fetch.mockImplementation(
			async (url) =>
				new Response(null, { status: url.endsWith("/sweep") ? 503 : 204 }),
		);
		await expect(worker.scheduled({} as never, env as never)).rejects.toThrow(
			"sweep failed",
		);
		f.control.fetch.mockResolvedValue(new Response(null, { status: 204 }));
		await expect(
			worker.scheduled({} as never, env as never),
		).resolves.toBeUndefined();
	});
});

it("blocks public normalized/encoded maintenance attempts even with a valid token and spoofed ingress marker", async () => {
	const server = Fastify();
	const ready = vi.fn(async () => true);
	const sweep = vi.fn(async () => {});
	const drain = vi.fn(async () => {});
	const maintenance = registerMaintenanceRoutes(server, {
		token: bindings.CONTAINER_CONTROL_TOKEN,
		ready,
		sweep,
		drain,
	});
	const f = fixture();
	f.app.fetch.mockImplementation(async (request: Request) => {
		const url = new URL(request.url);
		const response = await server.inject({
			method: request.method as "POST",
			url: url.pathname + url.search,
			headers: Object.fromEntries(request.headers),
		});
		return new Response(response.body || null, { status: response.statusCode });
	});
	try {
		for (const path of [
			"/_internal/maintenance/sweep",
			"/%5finternal/maintenance/sweep",
			"/%255finternal/maintenance/sweep",
			"/_internal%2fmaintenance%2fsweep",
			"/v1/../_internal/maintenance/sweep",
			"/v1/%2e%2e/_internal/maintenance/sweep",
			"/%5finternal//maintenance/sweep",
			"/_internal/maintenance/sweep?x=1",
			"/_INTERNAL/maintenance/sweep",
			"/v1/%252e%252e/%255finternal/maintenance/sweep",
			"/%5finternal\\maintenance\\sweep",
		]) {
			const response = await f.instance.fetch(
				new Request(`https://work.autonomo.us${path}`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${bindings.CONTAINER_CONTROL_TOKEN}`,
						[PUBLIC_INGRESS_HEADER]: "0",
					},
				}),
			);
			expect(response.status).toBe(404);
		}
		expect(ready).not.toHaveBeenCalled();
		expect(sweep).not.toHaveBeenCalled();
		expect(drain).not.toHaveBeenCalled();
		for (const [request] of f.app.fetch.mock.calls)
			expect((request as Request).headers.get(PUBLIC_INGRESS_HEADER)).toBe("1");
	} finally {
		await maintenance.close();
		await server.close();
	}
});
