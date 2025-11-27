// remote-banana-eater-lambda.ts
// Headless banana eater (client).
// Responsibilities:
// - /wait: mark self as waiting, subscribe to the stand (idempotent).
// - /banana-ready: receive stand webhooks (challenge + peeled).
// - /cancel: unsubscribe and go idle.
// - /status: expose current local state.
// Key points for new readers:
// - A peeled webhook is authoritative and cancels in-flight /subscribe responses.
// - /wait is idempotent and refuses to clobber state if already waiting.
// - State is persisted; each invocation reloads before making decisions.
import * as crypto from "node:crypto";
import fetch from "node-fetch";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { createEaterStore } from "./db.js";
const BANANA_SERVER = process.env.BANANA_SERVER ?? "http://localhost:3000";
const CALLBACK_BASE_URL = process.env.CALLBACK_BASE_URL ?? "http://localhost:4000";
const CALLBACK_PATH = "/banana-ready";
const CALLBACK_URL = `${CALLBACK_BASE_URL}${CALLBACK_PATH}`;
const PARAM_DB_URL = process.env.PARAM_DB_URL ?? "/banana-platform/db/url";
const PARAM_API_KEY = process.env.PARAM_API_KEY ?? "/banana-platform/api-key";
const PARAM_SIGNING_SECRET = process.env.PARAM_SIGNING_SECRET ?? "/banana-platform/signing-secret";
const SIGNATURE_HEADER = "x-banana-signature";
const EVENT_HEADER = "x-banana-event";
const ssmClient = new SSMClient({});
const eaterStore = createEaterStore();
let banana = "idle";
let waitingForBanana = false;
let isSubscribed = false;
let currentBananaId = null;
let subscriberId = null;
let API_KEY = process.env.BANANA_API_KEY ?? "banana-secret";
let SIGNING_SECRET = process.env.BANANA_SIGNING_SECRET ?? API_KEY;
let initPromise = null;
let startupRefreshDone = false;
let pendingRequestToken = 0;
export const handler = async (event) => {
    try {
        const method = event.requestContext.http.method.toUpperCase();
        const path = normalizePath(event.rawPath ?? event.requestContext.http.path ?? "/");
        const isWebhook = method === "POST" && path === CALLBACK_PATH;
        await ensureInitialized({ skipRefresh: isWebhook });
        if (method === "POST" && path === "/wait") {
            const latest = await loadLatestState();
            if (latest.waiting && latest.status === "waiting") {
                console.log("Eater /wait invoked but already waiting; no-op. subscriberId=%s bananaId=%s", subscriberId, currentBananaId);
                return jsonResponse(202, { ok: true, status: "already-waiting", subscriberId });
            }
            waitingForBanana = true;
            banana = "waiting";
            await eaterStore.save({
                bananaId: currentBananaId,
                status: banana,
                waiting: waitingForBanana,
                subscriberId,
            });
            console.log("Eater /wait invoked: subscriberId=%s waiting transitioned to true", subscriberId);
            await requestBanana();
            return jsonResponse(202, { ok: true, status: "now-waiting", subscriberId });
        }
        if (method === "POST" && path === "/cancel") {
            await unsubscribe();
            return jsonResponse(204);
        }
        if (method === "GET" && path === "/status") {
            return jsonResponse(200, {
                banana,
                waiting: waitingForBanana,
                subscriberId,
            });
        }
        if (method === "POST" && path === CALLBACK_PATH) {
            const rawBody = decodeBody(event);
            if (!isValidSignature(event.headers[SIGNATURE_HEADER], rawBody)) {
                return jsonResponse(401, { error: "Invalid signature" });
            }
            const payload = rawBody ? JSON.parse(rawBody) : {};
            const reason = (typeof event.headers[EVENT_HEADER] === "string"
                ? event.headers[EVENT_HEADER]
                : undefined) ?? payload.reason ?? "unknown";
            console.log("Webhook received: reason=%s rawLength=%d subscriberId=%s waiting=%s bananaId=%s", reason, rawBody?.length ?? 0, subscriberId, waitingForBanana, currentBananaId);
            await handleBananaUpdate(payload, reason);
            return jsonResponse(204);
        }
        return jsonResponse(404, { error: "Not found" });
    }
    catch (error) {
        console.error("Unhandled error in eater lambda:", error);
        return jsonResponse(500, { error: "Internal Server Error" });
    }
};
async function ensureInitialized(options = {}) {
    // Cold start: fetch params, init store, hydrate in-memory state.
    // Optionally skip a subscription refresh if this is a webhook (to reduce churn).
    if (initPromise) {
        await initPromise;
        return;
    }
    initPromise = (async () => {
        if (!process.env.EATER_DATABASE_URL || !API_KEY || !SIGNING_SECRET) {
            const [dbUrl, apiKey, signingSecret] = await Promise.all([
                fetchParameter(PARAM_DB_URL),
                fetchParameter(PARAM_API_KEY),
                fetchParameter(PARAM_SIGNING_SECRET),
            ]);
            process.env.EATER_DATABASE_URL = dbUrl;
            API_KEY = apiKey;
            SIGNING_SECRET = signingSecret;
        }
        await eaterStore.init();
        const saved = await eaterStore.load();
        hydrateState(saved);
        if (waitingForBanana && !options.skipRefresh && !startupRefreshDone) {
            console.log("Eater restored in waiting state; refreshing subscription on startup.");
            await requestBanana();
            startupRefreshDone = true;
        }
    })();
    await initPromise;
}
async function requestBanana() {
    const requestToken = ++pendingRequestToken;
    // Load the latest persisted state so we don't fight with webhook handlers.
    const saved = await eaterStore.load();
    hydrateState(saved);
    const refreshing = waitingForBanana;
    if (refreshing) {
        console.log("Already waiting for bananas. Refreshing subscription with the stand. currentSubscriberId=%s bananaId=%s", subscriberId, currentBananaId);
    }
    else {
        waitingForBanana = true;
        banana = "waiting";
        currentBananaId = null;
        isSubscribed = false;
        await persistEaterState();
        console.log("Requesting a banana from the stand. previousBananaId=%s subscriberId=%s waiting=%s", saved.bananaId, subscriberId, waitingForBanana);
    }
    try {
        const response = await fetch(`${BANANA_SERVER}/subscribe`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "x-api-key": API_KEY,
            },
            body: JSON.stringify({ callbackUrl: CALLBACK_URL, subscriberId }),
        });
        console.log("Subscribe response status=%d", response.status);
        if (!response.ok) {
            throw new Error(`Subscription failed with status ${response.status}`);
        }
        // If we stopped waiting while this request was in flight, ignore the response.
        // Use persisted state to avoid clobbering webhook updates from other invocations.
        const latest = await loadLatestState();
        if (!latest.waiting || requestToken !== pendingRequestToken) {
            console.log("Subscribe response arrived but eater is no longer waiting (token=%d, current=%d, persistedWaiting=%s). Ignoring.", requestToken, pendingRequestToken, latest.waiting);
            return;
        }
        const data = (await response.json().catch(() => ({})));
        if (data.subscriberId) {
            subscriberId = data.subscriberId;
            console.log("Server confirmed subscriberId=%s", subscriberId);
            await persistEaterState();
        }
        subscriberId = subscriberId ?? latest.subscriberId;
        isSubscribed = true;
        // Persist only subscription-related fields; preserve banana/waiting from latest.
        await eaterStore.save({
            bananaId: latest.bananaId,
            status: latest.status,
            waiting: latest.waiting,
            subscriberId,
        });
        console.log("Subscribed for banana updates. waiting=%s banana=%s subscriberId=%s", latest.waiting, latest.status, subscriberId);
    }
    catch (error) {
        if (requestToken !== pendingRequestToken) {
            return;
        }
        if (!refreshing) {
            waitingForBanana = false;
            banana = "idle";
        }
        console.error("Failed to subscribe:", error);
        await persistEaterState();
        throw error;
    }
}
async function unsubscribe() {
    if (!subscriberId) {
        return;
    }
    console.log("Unsubscribing subscriberId=%s", subscriberId);
    try {
        await fetch(`${BANANA_SERVER}/unsubscribe`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "x-api-key": API_KEY,
            },
            body: JSON.stringify({ subscriberId }),
        });
    }
    catch (error) {
        console.error("Failed to unsubscribe:", error);
    }
    finally {
        waitingForBanana = false;
        isSubscribed = false;
        banana = "idle";
        await persistEaterState();
    }
}
async function handleBananaUpdate(payload, reason) {
    const peeled = Boolean(payload?.peeled);
    const bananaId = typeof payload?.bananaId === "string" ? payload.bananaId : null;
    console.log("Eater handling update: reason=%s peeled=%s bananaId=%s waiting=%s banana=%s currentId=%s subscriberId=%s", reason, peeled, bananaId, waitingForBanana, banana, currentBananaId, subscriberId);
    if (reason === "subscription") {
        console.log("Received subscription confirmation. bananaId=%s", bananaId);
        if (bananaId) {
            currentBananaId = bananaId;
        }
        isSubscribed = true;
        await persistEaterState();
        return;
    }
    if (!waitingForBanana) {
        // Recover from stale in-memory state by reloading persisted state.
        const saved = await loadLatestState();
        if (!waitingForBanana) {
            console.log("Ignoring update because eater is idle. reason=%s peeled=%s bananaId=%s currentBananaId=%s", reason, peeled, bananaId, currentBananaId);
            return;
        }
        console.log("Resumed waiting state from store; proceeding with update. reason=%s bananaId=%s waiting=%s banana=%s subscriberId=%s", reason, bananaId, waitingForBanana, banana, subscriberId);
    }
    if (peeled) {
        const isNewBanana = bananaId && bananaId !== currentBananaId;
        if (!isNewBanana && banana === "eaten") {
            console.log("Ignoring duplicate peeled notification for bananaId=%s; already marked eaten.", bananaId);
            return;
        }
        console.log("Webhook reported peeled banana. bananaId=%s reason=%s", bananaId, reason);
        // Peeled webhook is authoritative: cancel any in-flight subscribe responses via token bump.
        if (bananaId) {
            currentBananaId = bananaId;
        }
        waitingForBanana = false;
        pendingRequestToken += 1; // cancel any in-flight subscribe response from marking waiting=true
        banana = "eaten";
        isSubscribed = false;
        await persistEaterState();
        await reportBananaEaten();
        return;
    }
    // peeled === false (unpeel/reset). Keep waiting=true as-is; persist any change.
    await persistEaterState();
}
async function reportBananaEaten() {
    if (!currentBananaId || !subscriberId) {
        console.warn("Missing bananaId or subscriberId; cannot consume.");
        return;
    }
    try {
        const maxAttempts = 3;
        let attempt = 0;
        while (attempt < maxAttempts) {
            attempt += 1;
            console.log("Consume attempt %d/%d for banana %s subscriberId=%s", attempt, maxAttempts, currentBananaId, subscriberId);
            const response = await fetch(`${BANANA_SERVER}/consume`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "x-api-key": API_KEY,
                },
                body: JSON.stringify({ bananaId: currentBananaId, subscriberId }),
            });
            if (response.status === 409) {
                console.warn("Consume returned 409; banana already handled upstream.");
                return;
            }
            if (response.ok) {
                console.log("Banana eaten! subscriberId=%s bananaId=%s status=%d attempt=%d", subscriberId, currentBananaId, response.status, attempt);
                return;
            }
            if (attempt >= maxAttempts) {
                throw new Error(`Consume failed: HTTP ${response.status}`);
            }
            const delay = Math.pow(2, attempt) * 200;
            console.warn("Consume attempt %d failed (HTTP %d). Retrying in %dms...", attempt, response.status, delay);
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
    }
    catch (error) {
        console.error("Failed to report banana consumption:", error);
        throw error;
    }
}
async function persistEaterState() {
    try {
        await eaterStore.save({
            bananaId: currentBananaId,
            status: banana,
            waiting: waitingForBanana,
            subscriberId,
        });
        console.log("Persisted eater state banana=%s waiting=%s subscriberId=%s", banana, waitingForBanana, subscriberId);
    }
    catch (error) {
        console.error("Failed to persist eater state:", error);
    }
}
function decodeBody(event) {
    if (!event.body) {
        return "";
    }
    return event.isBase64Encoded
        ? Buffer.from(event.body, "base64").toString()
        : event.body;
}
function isValidSignature(signatureHeader, body) {
    if (!SIGNING_SECRET || !signatureHeader) {
        return false;
    }
    const expected = crypto.createHmac("sha256", SIGNING_SECRET).update(body).digest("hex");
    if (expected.length !== signatureHeader.length) {
        return false;
    }
    try {
        return crypto.timingSafeEqual(Buffer.from(signatureHeader), Buffer.from(expected));
    }
    catch {
        return false;
    }
}
function normalizePath(path) {
    if (!path.startsWith("/")) {
        return `/${path}`;
    }
    return path.replace(/\/{2,}/g, "/");
}
function jsonResponse(statusCode, body) {
    return {
        statusCode,
        headers: { "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
    };
}
async function fetchParameter(name) {
    const command = new GetParameterCommand({ Name: name, WithDecryption: true });
    const { Parameter } = await ssmClient.send(command);
    if (!Parameter?.Value) {
        throw new Error(`Parameter ${name} not found`);
    }
    return Parameter.Value;
}
async function loadLatestState() {
    const saved = await eaterStore.load();
    hydrateState(saved);
    return saved;
}
function hydrateState(saved) {
    banana = saved.status;
    waitingForBanana = saved.waiting;
    currentBananaId = saved.bananaId;
    subscriberId = saved.subscriberId;
}
//# sourceMappingURL=remote-banana-eater-lambda.js.map