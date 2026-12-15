// The deveco-oauth plugin entry (hybrid architecture).
//
// The published opencode binary does NOT load external plugins' auth hooks, so
// this plugin cannot inject the DevEco Bearer token directly. Instead it uses a
// HYBRID approach:
//
//   1. On load, it starts a LOCAL PROXY server (DevEcoProxy) that holds the
//      DevEco credentials and forwards requests to the real DevEco backend.
//   2. The config hook injects a `deveco` provider whose baseURL points at the
//      local proxy. opencode then sends normal OpenAI-style requests to the
//      proxy; the proxy adds auth + applies DevEco URL quirks + forwards.
//
// The auth-hook fallback path (a third copy of the DevEco request quirks) was
// removed in the review pass: no released opencode 1.x loads external auth
// hooks, so the code was unreachable and every quirk had to be kept in sync in
// three places. The 2.x in-process plugin (src/plugin-v2/) is the native path
// on opencode 2.x.
import { DEVECO_DEFAULTS, OAUTH_DUMMY_KEY, PROVIDER_ID, exposedModelId, log, } from "./config.js";
import { loadPersistedModels } from "./models.js";
import { DevEcoProxy } from "./proxy.js";
// Default local proxy port. Kept in sync with README and the standalone CLI.
const PROXY_PORT = Number(process.env.DEVECO_PROXY_PORT) || 17128;
const PROXY_HOST = "127.0.0.1";
const PROXY_BASE_URL = `http://${PROXY_HOST}:${PROXY_PORT}/v2`;
// Proxy lifecycle — started once on plugin load.
let proxyStarted = null;
function startProxy() {
    if (!proxyStarted) {
        proxyStarted = (async () => {
            const proxy = new DevEcoProxy({ port: PROXY_PORT, hostname: PROXY_HOST });
            await proxy.start();
            return proxy;
        })().catch((err) => {
            proxyStarted = null; // allow retry
            log.error("failed to start DevEco proxy", { error: String(err) });
            throw err;
        });
    }
    return proxyStarted;
}
// ---------------------------------------------------------------------------
// config hook — inject a `deveco` provider that points at our local proxy.
// The model list comes from the catalog snapshot the last successful fetch
// persisted, so cloud-side model changes reach the picker on the next start;
// the static defaults cover a cold start. A user-owned entry keeps its own
// fields and per-model settings.
// ---------------------------------------------------------------------------
/**
 * Merge the cloud catalog with whatever the user configured: the cloud supplies
 * the metadata (context limits, effort tiers, modalities), an explicit user
 * entry still wins field by field.
 */
export function mergeModels(catalog, userModels) {
    const merged = { ...catalog };
    if (!userModels || typeof userModels !== "object")
        return merged;
    for (const [id, userModel] of Object.entries(userModels)) {
        const fromCatalog = merged[id];
        merged[id] =
            fromCatalog && userModel && typeof userModel === "object"
                ? { ...fromCatalog, ...userModel }
                : userModel;
    }
    return merged;
}
/** Rename catalog keys to the public ids clients select from. */
function exposeModelCatalog(models) {
    const exposed = {};
    for (const [id, info] of Object.entries(models))
        exposed[exposedModelId(id)] = info;
    return exposed;
}
export function applyConfigHook(cfg) {
    try {
        if (!cfg || typeof cfg !== "object")
            return;
        cfg.provider ??= {};
        const persisted = loadPersistedModels();
        const persistedModels = persisted?.config.models;
        const catalog = exposeModelCatalog(persistedModels && Object.keys(persistedModels).length > 0
            ? persistedModels
            : DEVECO_DEFAULTS.provider.models);
        const existing = cfg.provider[PROVIDER_ID];
        if (!existing) {
            const provider = {
                name: "DevEco Code",
                npm: "@ai-sdk/openai-compatible",
                api: PROXY_BASE_URL,
                env: [],
                options: { apiKey: OAUTH_DUMMY_KEY, baseURL: PROXY_BASE_URL },
                models: { ...catalog },
            };
            cfg.provider[PROVIDER_ID] = provider;
        }
        else if (typeof existing === "object") {
            // A user-owned entry keeps its own fields (baseURL, options, …); only the
            // model list is merged into it. Rename legacy bare ids before merging so
            // an existing `GLM-5.3` override lands on the exposed `GLM-5.3-DevEco`.
            const entry = existing;
            const userModels = entry.models && typeof entry.models === "object"
                ? exposeModelCatalog(entry.models)
                : entry.models;
            entry.models = mergeModels({ ...catalog }, userModels);
        }
        // opencode resolves the small model from this top-level field (the DevEco
        // fork reads task_default_model_map directly), so pointing it at the
        // cloud's declared model keeps title generation and similar side-tasks on
        // the model DevEco intends. A user-set small_model wins.
        const small = persisted?.taskMap?.small_model;
        if (small && typeof small === "string" && !cfg.small_model) {
            cfg.small_model = `${PROVIDER_ID}/${exposedModelId(small)}`;
        }
    }
    catch (err) {
        log.error("config hook failed", { error: String(err) });
    }
}
// ---------------------------------------------------------------------------
// Plugin export
// ---------------------------------------------------------------------------
export const DevEcoPlugin = async (_input) => {
    log.info("deveco-oauth plugin LOADED; starting local proxy");
    // Start the proxy (fire-and-forget; failures are logged).
    void startProxy().catch(() => {
        /* logged in startProxy */
    });
    return {
        config: async (cfg) => applyConfigHook(cfg),
    };
};
