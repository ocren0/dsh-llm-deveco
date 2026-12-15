// Stable per-conversation key shared by the 1.x proxy (src/proxy.ts), the 2.x
// in-process plugin (src/plugin-v2/fetch.ts) and the 1.x config-hook path
// (src/plugin.ts). It used to live in proxy.ts with a copy in fetch.ts; the
// single home keeps the two request paths from drifting.
import { createHash, randomUUID } from "node:crypto";
/**
 * Neither the Anthropic nor the OpenAI wire format carries a session id, but a
 * conversation's opening user message never changes as it grows — so by default
 * we hash only that first user message. This keeps the Chat-Id stable even when
 * Claude Code's system prompt contains volatile content (date, cwd, etc.),
 * which previously minted a new DevEco session every turn and hit the upstream
 * "New session request rate exceeded" 403.
 *
 * Set DEVECO_SESSION_KEY_MODE=system-first to restore the old behaviour
 * (system + first message) if you need system prompts to separate sessions.
 */
export function conversationKey(body) {
    try {
        const b = body;
        const mode = (process.env.DEVECO_SESSION_KEY_MODE || "first-message").toLowerCase();
        const messages = b.messages ?? [];
        // The OpenAI wire format puts the system prompt at messages[0], and
        // opencode's system prompt carries volatile content (current time, cwd…),
        // so the stable anchor is the conversation's FIRST *user* message, not
        // messages[0]. Anthropic requests keep `system` in its own field, so the
        // first user message works for both wire formats.
        const firstUserMessage = messages.find((m) => !!m && typeof m === "object" && m.role === "user") ?? messages[0] ?? "";
        // system-first mode keys on the system prompt too. Anthropic carries it in
        // the top-level `system` field; OpenAI puts it in the first system message.
        const systemMessage = messages.find((m) => !!m && typeof m === "object" && m.role === "system");
        const systemText = (typeof b.system === "string" ? b.system : "") ||
            (typeof systemMessage?.content === "string" ? systemMessage.content : "");
        const head = mode === "system-first"
            ? JSON.stringify([systemText, firstUserMessage])
            : JSON.stringify(firstUserMessage);
        return createHash("sha256").update(head).digest("hex").slice(0, 32);
    }
    catch {
        return randomUUID().replace(/-/g, "");
    }
}
