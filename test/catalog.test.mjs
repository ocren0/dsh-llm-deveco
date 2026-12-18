import assert from "node:assert/strict";
import { test } from "node:test";

import {
	DEFAULT_CONTEXT_WINDOW,
	DEFAULT_MAX_TOKENS,
	buildModelDescriptors,
	filterCatalog,
	mergeCatalogs,
	parseModelCatalog,
	portCandidates,
	positiveInt,
	resolveCatalog,
	singleFlight
} from "../lib/catalog.js";

test("positiveInt accepts numbers and numeric strings, flooring fractions", () => {
	assert.equal(positiveInt(5, 1), 5);
	assert.equal(positiveInt(12.9, 1), 12);
	assert.equal(positiveInt("4096", 1), 4096);
	assert.equal(positiveInt(" 24 ", 1), 24);
	assert.equal(positiveInt("12px", 1), 12);
});

test("positiveInt falls back for zero, negatives, empty and non-finite input", () => {
	for (const value of [0, -3, 0.5, "", null, undefined, "abc", NaN, Infinity, -Infinity, {}]) {
		assert.equal(positiveInt(value, 99), 99, `value ${String(value)} should fall back`);
	}
});

test("parseModelCatalog maps the real /v2/models shape and names models by id", () => {
	const body = {
		object: "list",
		data: [
			{ id: "DeepSeek-V4.1-Flash-1017", context_length: 1048576, max_output_tokens: 131072 },
			{ id: "GLM-5.3-DevEco", context_length: 170000, max_output_tokens: 32000 }
		]
	};
	assert.deepEqual(parseModelCatalog(body, new Set()), [
		{ id: "DeepSeek-V4.1-Flash-1017", name: "DeepSeek-V4.1-Flash-1017", contextWindow: 1048576, maxTokens: 131072 },
		{ id: "GLM-5.3-DevEco", name: "GLM-5.3-DevEco", contextWindow: 170000, maxTokens: 32000 }
	]);
});

test("parseModelCatalog reads numeric strings and falls back on missing or bad sizes", () => {
	const body = {
		data: [
			{ id: "stringy", context_length: "131072", max_output_tokens: "16384" },
			{ id: "bare" },
			{ id: "bad", context_length: 0, max_output_tokens: -1 },
			{ id: "small", context_length: 4096 },
			{ id: "nulls", context_length: null, max_output_tokens: "lots" }
		]
	};
	assert.deepEqual(parseModelCatalog(body), [
		{ id: "stringy", name: "stringy", contextWindow: 131072, maxTokens: 16384 },
		{ id: "bare", name: "bare", contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS },
		{ id: "bad", name: "bad", contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS },
		{ id: "small", name: "small", contextWindow: 4096, maxTokens: 4096 },
		{ id: "nulls", name: "nulls", contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: DEFAULT_MAX_TOKENS }
	]);
});

test("parseModelCatalog skips unusable entries and tolerates malformed bodies", () => {
	const body = { data: [null, {}, { id: "" }, { id: 42 }, { id: "ok", context_length: 1000, max_output_tokens: 5000 }] };
	assert.deepEqual(parseModelCatalog(body), [{ id: "ok", name: "ok", contextWindow: 1000, maxTokens: 5000 }]);
	assert.deepEqual(parseModelCatalog(null), []);
	assert.deepEqual(parseModelCatalog({}), []);
	assert.deepEqual(parseModelCatalog({ data: "nope" }), []);
});

test("parseModelCatalog honours modelIds as a Set or an array; an empty filter means everything", () => {
	const body = { data: [{ id: "a" }, { id: "b" }, { id: "c" }] };
	assert.deepEqual(parseModelCatalog(body, new Set(["b"])).map((m) => m.id), ["b"]);
	assert.deepEqual(parseModelCatalog(body, ["a", "c"]).map((m) => m.id), ["a", "c"]);
	// An allow-list that matches nothing yields an empty catalog; the caller then keeps the current list.
	assert.deepEqual(parseModelCatalog(body, new Set(["zzz"])), []);
	assert.equal(parseModelCatalog(body, new Set()).length, 3);
	assert.equal(parseModelCatalog(body, []).length, 3);
});

test("portCandidates tries the preferred port, then consecutive extras", () => {
	assert.deepEqual(portCandidates(17128, 2), [17128, 17129, 17130]);
	assert.deepEqual(portCandidates(17128, 0), [17128]);
});

test("portCandidates never proposes a port above 65535", () => {
	assert.deepEqual(portCandidates(65534, 2), [65534, 65535]);
	assert.deepEqual(portCandidates(65535, 3), [65535]);
	assert.deepEqual(portCandidates(65530, 999), [65530, 65531, 65532, 65533, 65534, 65535]);
});

test("buildModelDescriptors builds text-only zero-cost pi-ai descriptors", () => {
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const descriptors = buildModelDescriptors(
		[{ id: "m1", name: "m1", contextWindow: 100000, maxTokens: 32000 }],
		{ provider: "deveco-code", baseUrl: "http://127.0.0.1:17128/v2", cost }
	);
	assert.deepEqual(descriptors, [
		{
			id: "m1",
			name: "m1",
			api: "openai-completions",
			provider: "deveco-code",
			baseUrl: "http://127.0.0.1:17128/v2",
			input: ["text"],
			cost,
			contextWindow: 100000,
			maxTokens: 32000,
			reasoning: false,
			compat: { supportsReasoningEffort: false }
		}
	]);
});

test("buildModelDescriptors clamps maxTokens to at least 1 and at most the context window", () => {
	const options = { provider: "p", baseUrl: "http://x", cost: {} };
	const [tooBig, zero] = buildModelDescriptors(
		[
			{ id: "a", name: "a", contextWindow: 1000, maxTokens: 5000 },
			{ id: "b", name: "b", contextWindow: 1000, maxTokens: 0 }
		],
		options
	);
	assert.equal(tooBig.maxTokens, 1000);
	assert.equal(zero.maxTokens, 1);
	assert.deepEqual(buildModelDescriptors([], options), []);
});

test("singleFlight runs the first call immediately and shares one pending promise", async () => {
	let runs = 0;
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const run = singleFlight(async () => {
		runs += 1;
		await gate;
		return `run-${runs}`;
	});
	const first = run();
	const second = run();
	assert.equal(second, first, "concurrent callers must receive the same promise");
	assert.equal(runs, 1);
	release();
	assert.equal(await first, "run-1");
	assert.equal(await second, "run-1");
	assert.equal(runs, 1);
	// Once settled, the next call starts a fresh run.
	assert.equal(await run(), "run-2");
	assert.equal(runs, 2);
});

test("singleFlight resets after a rejected task so later calls still run", async () => {
	let runs = 0;
	const run = singleFlight(async () => {
		runs += 1;
		if (runs === 1) throw new Error("boom");
		return "ok";
	});
	await assert.rejects(run, /boom/);
	assert.equal(await run(), "ok");
	assert.equal(runs, 2);
});

test("singleFlight resets after a synchronous throw inside the task", async () => {
	let runs = 0;
	const run = singleFlight(() => {
		runs += 1;
		if (runs === 1) throw new Error("sync boom");
		return runs;
	});
	await assert.rejects(run, /sync boom/);
	assert.equal(await run(), 2);
});

test("filterCatalog applies the modelIds allow-list to a built-in catalog", () => {
	const catalog = [{ id: "a" }, { id: "b" }, { id: "c" }];
	assert.deepEqual(filterCatalog(catalog, new Set()).map((m) => m.id), ["a", "b", "c"]);
	assert.deepEqual(filterCatalog(catalog, []).map((m) => m.id), ["a", "b", "c"]);
	assert.deepEqual(filterCatalog(catalog, new Set(["b"])).map((m) => m.id), ["b"]);
	assert.deepEqual(filterCatalog(catalog, ["a", "c"]).map((m) => m.id), ["a", "c"]);
	assert.deepEqual(filterCatalog(catalog, new Set()), catalog);
	assert.notEqual(filterCatalog(catalog, new Set()), catalog, "must not hand out the caller's array");
});

test("mergeCatalogs unions by id, keeps primary order and lets primary win", () => {
	const primary = [
		{ id: "deepseek", maxTokens: 1 },
		{ id: "shared", maxTokens: 1 }
	];
	const secondary = [
		{ id: "shared", maxTokens: 2 },
		{ id: "glm", maxTokens: 3 }
	];
	assert.deepEqual(mergeCatalogs(primary, secondary), [
		{ id: "deepseek", maxTokens: 1 },
		{ id: "shared", maxTokens: 1 },
		{ id: "glm", maxTokens: 3 }
	]);
	assert.deepEqual(mergeCatalogs([], secondary), secondary);
	assert.deepEqual(mergeCatalogs(primary, []), primary);
});

test("resolveCatalog trusts the proxy only when it is authenticated", () => {
	const proxyCatalog = [
		{ id: "GLM-5.1-DevEco", contextWindow: 170000, maxTokens: 32000 },
		{ id: "GLM-5.3-DevEco", contextWindow: 170000, maxTokens: 32000 }
	];
	const builtinCatalog = [{ id: "DeepSeek-V4.1-Flash-1017", contextWindow: 1048576, maxTokens: 131072 }];

	// Signed in: the proxy is reading the channel, so its answer is the truth.
	assert.deepEqual(
		resolveCatalog({ proxyCatalog, proxyAuthenticated: true, builtinCatalog, filterIds: new Set() }),
		proxyCatalog
	);
	// Signed out: the proxy is replaying its frozen static defaults, which is how a
	// DeepSeek-only channel advertised two GLM ids. The built-in catalog wins.
	assert.deepEqual(
		resolveCatalog({ proxyCatalog, proxyAuthenticated: false, builtinCatalog, filterIds: new Set() }),
		builtinCatalog
	);
});

test("resolveCatalog falls back instead of returning an empty or filtered-out list", () => {
	const proxyCatalog = [{ id: "GLM-5.3-DevEco" }];
	const builtinCatalog = [{ id: "DeepSeek-V4.1-Flash-1017" }];
	// Signed in but the proxy advertised nothing: keep a usable list.
	assert.deepEqual(
		resolveCatalog({ proxyCatalog: [], proxyAuthenticated: true, builtinCatalog, filterIds: new Set() }),
		builtinCatalog
	);
	// The allow-list applies to whichever catalog wins.
	assert.deepEqual(
		resolveCatalog({ proxyCatalog, proxyAuthenticated: true, builtinCatalog, filterIds: new Set(["GLM-5.3-DevEco"]) }),
		proxyCatalog
	);
	assert.deepEqual(
		resolveCatalog({ proxyCatalog, proxyAuthenticated: false, builtinCatalog, filterIds: new Set(["GLM-5.3-DevEco"]) }),
		proxyCatalog,
		"an allow-list nothing built-in matches must still surface what the proxy has"
	);
});
