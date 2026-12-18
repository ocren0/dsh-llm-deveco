/**
 * Pure helpers for dsh-llm-deveco.
 *
 * Nothing in this file imports Cordis, DSH or pi-ai, so it can be unit-tested
 * with plain `node --test` without the host installed.
 */

/** Context window assumed when the proxy omits or mangles `context_length`. */
export const DEFAULT_CONTEXT_WINDOW = 32768;

/** Output-token cap assumed when the proxy omits or mangles `max_output_tokens`. */
export const DEFAULT_MAX_TOKENS = 8192;

/** One positive integer, or the fallback. Upstream sometimes sends sizes as strings. */
export function positiveInt(value, fallback) {
	const parsed = typeof value === "number" ? value : parseInt(String(value ?? ""), 10);
	if (!Number.isFinite(parsed)) return fallback;
	const floored = Math.floor(parsed);
	return floored > 0 ? floored : fallback;
}

/**
 * Turn the body of `/v2/models` into the plugin's internal catalog entries.
 * Entries without a usable id are skipped; `filterIds` (when non-empty)
 * restricts the result to the ids the user allowed.
 */
export function parseModelCatalog(body, filterIds) {
	const data = Array.isArray(body?.data) ? body.data : [];
	const restrict = filterIds instanceof Set ? filterIds : new Set(Array.isArray(filterIds) ? filterIds : []);
	const catalog = [];
	for (const entry of data) {
		if (typeof entry?.id !== "string" || entry.id === "") continue;
		if (restrict.size > 0 && !restrict.has(entry.id)) continue;
		const contextWindow = positiveInt(entry.context_length, DEFAULT_CONTEXT_WINDOW);
		catalog.push({
			id: entry.id,
			name: entry.id,
			contextWindow,
			maxTokens: positiveInt(entry.max_output_tokens, Math.min(DEFAULT_MAX_TOKENS, contextWindow))
		});
	}
	return catalog;
}

/** Apply the `modelIds` allow-list to an already-built catalog (empty = all). */
export function filterCatalog(catalog, filterIds) {
	const restrict = filterIds instanceof Set ? filterIds : new Set(Array.isArray(filterIds) ? filterIds : []);
	if (restrict.size === 0) return catalog.slice();
	return catalog.filter((entry) => restrict.has(entry.id));
}

/**
 * Union two catalogs by id: `primary` wins and keeps its order, `secondary`
 * only contributes ids `primary` does not list.
 */
export function mergeCatalogs(primary, secondary) {
	const seen = new Set();
	const merged = [];
	for (const entry of [...primary, ...secondary]) {
		if (seen.has(entry.id)) continue;
		seen.add(entry.id);
		merged.push(entry);
	}
	return merged;
}

/**
 * The catalog the provider should advertise.
 *
 * An unauthenticated DevEco proxy answers `/v2/models` from the static defaults
 * compiled into it — a guess frozen at build time. That is exactly how a
 * DeepSeek-only channel ended up advertising two GLM ids: the proxy had no
 * token, so it served its stale defaults instead of the channel catalog. The
 * proxy's answer therefore only counts once it is authenticated; until then the
 * plugin's own built-in catalog is used, because the plugin ships with the
 * channel's current models.
 */
export function resolveCatalog({ proxyCatalog, proxyAuthenticated, builtinCatalog, filterIds }) {
	const proxied = filterCatalog(proxyCatalog, filterIds);
	if (proxyAuthenticated && proxied.length > 0) return proxied;
	const builtin = filterCatalog(builtinCatalog, filterIds);
	return builtin.length > 0 ? builtin : proxied;
}

/**
 * Consecutive ports to try: the preferred one first, then up to `extraPorts`
 * more. Never goes past 65535.
 */
export function portCandidates(basePort, extraPorts) {
	const candidates = [];
	for (let index = 0; index <= extraPorts; index += 1) {
		const port = basePort + index;
		if (port <= 65535) candidates.push(port);
	}
	return candidates;
}

/**
 * Build the pi-ai model descriptors the adapter lists. Called on every read so
 * that a catalog refresh shows up immediately.
 */
export function buildModelDescriptors(models, { provider, baseUrl, cost }) {
	return models.map((info) => ({
		id: info.id,
		name: info.name,
		api: "openai-completions",
		provider,
		baseUrl,
		input: ["text"],
		cost,
		contextWindow: info.contextWindow,
		maxTokens: Math.max(1, Math.min(info.maxTokens, info.contextWindow)),
		reasoning: false,
		compat: { supportsReasoningEffort: false }
	}));
}

/**
 * Wrap a task so only one run is in flight at a time: concurrent callers share
 * the pending promise, and a later call starts fresh once it has settled.
 *
 * This is the guard that keeps the boot-time and interval-driven catalog
 * refreshes from racing each other. (An earlier hand-rolled version stored
 * `null` for "idle" while testing `!== undefined`, so the first refresh never
 * ran at all; the regression test lives in test/catalog.test.mjs.)
 */
export function singleFlight(task) {
	let inflight;
	return () => {
		if (inflight !== undefined) return inflight;
		let pending;
		try {
			pending = task();
		} catch (error) {
			// Promise callbacks are always asynchronous, so even a task that throws
			// synchronously cannot clear `inflight` before the assignment below.
			pending = Promise.reject(error);
		}
		inflight = Promise.resolve(pending).finally(() => {
			inflight = undefined;
		});
		return inflight;
	};
}
