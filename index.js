/**
 * dsh-llm-deveco — DevEco Code（华为）免费模型接入 DeepSeek Harness。
 *
 * 插件负责两件事：
 * 1. 托管本地 DevEco OAuth 代理（`proxy/dist/proxy.js`，来自 @wanghui-code/deveco-oauth）：
 *    默认 127.0.0.1:17128；若该端口已有健康代理则直接复用，不抢占、不回收外部进程。
 * 2. 把代理暴露的 OpenAI 兼容接口注册成宿主 provider `deveco-code`，
 *    模型目录从代理的 `/v2/models` 动态读取，读不到时回落到内置清单。
 *
 * 登录态不在这里管理：代理自己读写 `~/.config/opencode/deveco-oauth/jwt.json`，
 * 用户浏览器打开 `http://127.0.0.1:<port>/v2/login` 即可完成华为账号登录。
 */
import z from "@deepseek-ai/schemastery";
import { resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { buildModelDescriptors, parseModelCatalog, portCandidates, resolveCatalog, singleFlight } from "./lib/catalog.js";

/** Stable Cordis plugin name. */
export const name = "dsh-llm-deveco";

/** `llm` must be up before a provider route can be registered. */
export const inject = ["llm"];

/** The provider id this plugin owns. */
const PROVIDER_ID = "deveco-code";
const PROVIDER_DISPLAY_NAME = "DevEco Code";
const SETTINGS_NS = "dsh-llm-deveco";

/**
 * 代理不做真实鉴权：token 由代理自己持有，客户端随便给个非空串即可。
 * 但 `PiAiAdapter.listModels` 在 `resolveApiKey` 抛 MISSING_CREDENTIAL 时返回空目录，
 * 所以这个占位串是「让模型列表可见」的必要条件。
 */
const API_KEY_PLACEHOLDER = "deveco-oauth";

const LOOPBACK = "127.0.0.1";
const PROXY_URL = new URL("./proxy/dist/proxy.js", import.meta.url).href;

/**
 * 内置目录，也是代理「尚未登录」时模型选择器显示的内容。
 *
 * 代理未登录时 `/v2/models` 返回的是它编译期写死的静态清单（见
 * `proxy/dist/config.js` 的 `DEVECO_DEFAULTS`），不是渠道真实目录。旧版清单里
 * 只有 GLM-5.1 / GLM-5.3，而上游 modelConfig 的 version 20 只剩
 * DeepSeek-V4.1-Flash-1017（外加被黑名单掉的视觉模型
 * Qwen3_5_397B_A17B_w8a8_single）——这正是「本机能用 DeepSeek，插件列表里却只有
 * 两个 GLM」的原因。所以内置目录跟随上游当前清单；登录之后仍然以代理返回的
 * 实时目录为准。
 */
const BUILTIN_MODELS = [
	{
		id: "DeepSeek-V4.1-Flash-1017",
		name: "DeepSeek V4.1 Flash (DevEco)",
		contextWindow: 1048576,
		maxTokens: 131072
	}
];

/** 本插件不参与 pi-ai 的凭据生命周期：一切走代理里的 jwt.json。 */
const INERT_AUTH = {
	credentials: {
		async read() {},
		async list() {
			return [];
		},
		async modify() {
			throw new Error("dsh-llm-deveco: the deveco-code route has no pi-ai credential lifecycle");
		},
		async delete() {}
	},
	authContext: {
		async env() {},
		async fileExists() {
			return false;
		}
	}
};

/**
 * pi-ai's provider-level auth. The proxy ignores the bearer token, but pi-ai's
 * `applyAuth` refuses to stream (`Provider is not configured`) unless the
 * provider declares an `apiKey` method that resolves. The real value comes
 * from `PiAiAdapter`'s `resolveApiKey` (passed as the request's `apiKey`).
 */
const PROXY_AUTH = {
	apiKey: {
		name: "DevEco OAuth proxy",
		resolve: async () => ({ auth: { apiKey: API_KEY_PLACEHOLDER }, source: "deveco-oauth proxy" })
	}
};

/** 免费额度没有可计算的单价，报 0 让宿主不要按 token 估算花费。 */
const NO_COST = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0
};

export const Config = z.object({
	port: z.number().step(1).min(1).max(65535).default(17128).description("Local DevEco proxy port. Default 17128."),
	extraPorts: z.number().step(1).min(0).max(20).default(2).description("When the preferred port cannot be used, how many consecutive ports above it may be tried (17129, 17130, ...)."),
	reuseExisting: z.boolean().default(true).description("Reuse a healthy proxy already listening on the port instead of starting one, and never stop a proxy this plugin did not start."),
	displayName: z.string().default(PROVIDER_DISPLAY_NAME).description("Provider name shown in the model picker."),
	modelIds: z.array(z.string()).default([]).description("Restrict the visible models to these ids. Empty means every model the proxy advertises."),
	refreshMinutes: z.number().step(1).min(0).default(10).description("How often the model list is re-read from the proxy. 0 disables the refresh."),
});

/** Ask a port whether a DevEco proxy already answers there. */
async function probeStatus(port) {
	try {
		const response = await fetch(`http://${LOOPBACK}:${port}/v2/status`, { signal: AbortSignal.timeout(1500) });
		if (!response.ok) return undefined;
		const body = await response.json();
		return typeof body === "object" && body !== null ? body : undefined;
	} catch {
		return undefined;
	}
}

export function apply(ctx, config) {
	/** The namespace the HOST actually serves this plugin under (Loader entry id). */
	const settingsNs = (() => {
		const id = ctx?.fiber?.entry?.options?.id;
		return typeof id === "string" && id !== "" ? id : SETTINGS_NS;
	})();

	const displayName =
		typeof config.displayName === "string" && config.displayName.trim() !== "" ? config.displayName.trim() : PROVIDER_DISPLAY_NAME;
	const basePort = Number.isInteger(config.port) ? config.port : 17128;
	const extraPorts = Number.isInteger(config.extraPorts) ? config.extraPorts : 2;
	const reuseExisting = config.reuseExisting !== false;
	const filterIds = new Set(Array.isArray(config.modelIds) ? config.modelIds.filter((id) => typeof id === "string" && id !== "") : []);
	const refreshMinutes = Number.isInteger(config.refreshMinutes) ? config.refreshMinutes : 10;

	let livePort = basePort;
	/** The proxy this plugin started, if any. External proxies are never stored here. */
	let ownedProxy = null;
	let models = BUILTIN_MODELS.slice();
	/** Whether the proxy holds DevEco credentials; only then is its catalog real. */
	let proxyAuthenticated = false;
	let lastRefreshAt = 0;
	let disposed = false;

	const baseUrlOf = (port) => `http://${LOOPBACK}:${port}/v2`;
	const baseUrl = () => baseUrlOf(livePort);

	/** The pi-ai descriptors the adapter lists. Rebuilt per read so a refresh shows up immediately. */
	const buildModels = () => buildModelDescriptors(models, { provider: PROVIDER_ID, baseUrl: baseUrl(), cost: NO_COST });

	const provider = {
		...createProvider({
			id: PROVIDER_ID,
			name: displayName,
			auth: PROXY_AUTH,
			api: openAICompletionsApi(),
			models: []
		}),
		getModels: () => buildModels(),
		// `createProvider` closes `getAllModels` over the (empty) baseline list it was
		// constructed with, so the live catalog has to be wired here as well.
		getAllModels: () => buildModels()
	};

	const profile = {
		provider: PROVIDER_ID,
		displayName,
		// The host's idle watchdog expects a positive timeout; every adapter profile
		// carries one (the official pi-ai adapter defaults to 300 s as well).
		streamIdleTimeoutMs: 300_000,
		retryPolicy: resolveRetryPolicy(void 0, "dsh-llm-deveco retryPolicy"),
		configuredMaxTokens: new Map(),
		modelErrors: new Map(),
		piProvider: provider
	};

	const profiles = new Map([[PROVIDER_ID, profile]]);
	const adapter = new PiAiAdapter({
		profiles: () => profiles,
		auth: INERT_AUTH,
		resolveApiKey: async () => API_KEY_PLACEHOLDER
	});

	try {
		ctx.llm.registerAdapter([PROVIDER_ID], adapter);
		ctx.llm.registerConfigurableProviders([
			{
				provider: PROVIDER_ID,
				displayName,
				settingsNs,
				settingsPath: [],
				declared: false
			}
		]);
	} catch (error) {
		ctx.logger.error("dsh-llm-deveco: provider registration failed", error);
		return;
	}

	/**
	 * Read `/v2/status` and `/v2/models`, then recompute the catalog.
	 *
	 * The status probe is not optional: a logged-out proxy answers `/v2/models`
	 * from its frozen static defaults, which is how this plugin ended up listing
	 * two GLM ids on a DeepSeek-only channel. Its catalog is therefore only
	 * trusted when `logged_in` is true; otherwise the built-in catalog wins.
	 */
	const refreshModels = singleFlight(async () => {
		const status = await probeStatus(livePort);
		if (status !== undefined) proxyAuthenticated = status.logged_in === true;

		let proxyCatalog = [];
		try {
			const response = await fetch(`${baseUrl()}/models`, {
				headers: { Authorization: `Bearer ${API_KEY_PLACEHOLDER}` },
				signal: AbortSignal.timeout(8000)
			});
			if (!response.ok) throw new Error(`models endpoint answered HTTP ${response.status}`);
			proxyCatalog = parseModelCatalog(await response.json(), filterIds);
		} catch (error) {
			ctx.logger.warn(`dsh-llm-deveco: cannot read the proxy model list (${error instanceof Error ? error.message : String(error)})`);
		}

		const next = resolveCatalog({
			proxyCatalog,
			proxyAuthenticated,
			builtinCatalog: BUILTIN_MODELS,
			filterIds
		});
		if (next.length > 0) models = next;
		lastRefreshAt = Date.now();
		return proxyAuthenticated;
	});

	const stopOwnedProxy = async () => {
		const proxy = ownedProxy;
		ownedProxy = null;
		if (proxy === null) return;
		try {
			await proxy.stop();
		} catch (error) {
			ctx.logger.warn(`dsh-llm-deveco: proxy shutdown failed (${error instanceof Error ? error.message : String(error)})`);
		}
	};

	/**
	 * Reuse a healthy proxy when asked, otherwise start one on the first usable port.
	 * The proxy this plugin starts is the only one it ever stops.
	 */
	const startProxy = async () => {
		const candidates = portCandidates(basePort, extraPorts);
		if (reuseExisting) {
			for (const port of candidates) {
				const status = await probeStatus(port);
				if (status === undefined) continue;
				livePort = port;
				ctx.logger.info(
					`dsh-llm-deveco: reusing the DevEco proxy already listening on http://${LOOPBACK}:${port} (logged_in=${String(status.logged_in)})`
				);
				return true;
			}
		}
		const { runProxy } = await import(PROXY_URL);
		for (const port of candidates) {
			try {
				const proxy = await runProxy({ port });
				if (disposed) {
					await proxy.stop();
					return false;
				}
				ownedProxy = proxy;
				livePort = port;
				ctx.logger.info(`dsh-llm-deveco: DevEco proxy started on http://${LOOPBACK}:${port}`);
				return true;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.logger.warn(`dsh-llm-deveco: cannot listen on ${port} (${message})`);
			}
		}
		ctx.logger.error(
			`dsh-llm-deveco: no DevEco proxy is reachable on ports ${candidates.join(", ")}; the provider stays registered but requests will fail until one is running`
		);
		return false;
	};

	ctx.effect(() => {
		const boot = (async () => {
			const ready = await startProxy();
			if (!ready || disposed) return;
			const authenticated = await refreshModels();
			if (disposed) return;
			if (!authenticated) {
				ctx.logger.info(
					`dsh-llm-deveco: no DevEco account is signed in yet, so the model list is the plugin's built-in catalog (DeepSeek-V4.1-Flash-1017). Open http://${LOOPBACK}:${livePort}/v2/login in a browser to sign in and switch to the live channel catalog`
				);
			}
		})().catch((error) => {
			ctx.logger.error("dsh-llm-deveco: proxy bootstrap failed", error);
		});
		void boot;

		const timer =
			refreshMinutes > 0
				? setInterval(() => {
						if (disposed) return;
						if (Date.now() - lastRefreshAt < refreshMinutes * 60_000) return;
						void refreshModels();
					}, 60_000)
				: undefined;

		return async () => {
			disposed = true;
			if (timer !== undefined) clearInterval(timer);
			await stopOwnedProxy();
		};
	});
}
