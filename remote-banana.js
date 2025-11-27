// remote-banana.ts (Lambda version)
// Acts as the banana stand (server).
// Responsibilities:
// - Hold the single banana state (peeled? assigned?).
// - Let eaters subscribe (/subscribe) with a webhook.
// - Let operators peel (/peel) and eaters report eaten (/consume).
// - Notify exactly one waiting subscriber when a peeled banana is available.
// Notes for new readers:
// - Every cross-entity change happens inside a DB transaction with the banana row locked.
// - /peel and /wait are idempotent to survive retries.
// - Webhooks are sent only after a transaction commits.
import * as crypto from "node:crypto";
import fetch from "node-fetch";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { createBananaStore } from "./db.js";
const SIGNATURE_HEADER = "x-banana-signature";
const EVENT_HEADER = "x-banana-event";
const PARAM_DB_URL = process.env.PARAM_DB_URL ?? "/banana-platform/db/url";
const PARAM_API_KEY = process.env.PARAM_API_KEY ?? "/banana-platform/api-key";
const PARAM_SIGNING_SECRET = process.env.PARAM_SIGNING_SECRET ?? "/banana-platform/signing-secret";
const ssmClient = new SSMClient({});
const bananaStore = createBananaStore();
let peeled = false;
let currentBananaId = null;
let currentAssignedSubscriberId = null;
let lastAssignedSubscriberForNotify = null;
let API_KEY = process.env.BANANA_API_KEY;
let SIGNING_SECRET = process.env.BANANA_SIGNING_SECRET ?? API_KEY;
const MAX_FAILURES = 3;
let initPromise = null;
export const handler = async (event) => {
    try {
        await ensureInitialized();
        return await routeRequest(event);
    }
    catch (error) {
        console.error("Unhandled error:", error);
        return jsonResponse(500, { error: "Internal Server Error" });
    }
};
async function ensureInitialized() {
    // Cold start hook: fetch secrets, initialize the store, and restore in-memory state.
    // The restored state is only a cache; the DB remains the source of truth.
    if (initPromise) {
        await initPromise;
        return;
    }
    initPromise = (async () => {
        if (!process.env.BANANA_DATABASE_URL || !API_KEY || !SIGNING_SECRET) {
            const [dbUrl, apiKey, signingSecret] = await Promise.all([
                fetchParameter(PARAM_DB_URL),
                fetchParameter(PARAM_API_KEY),
                fetchParameter(PARAM_SIGNING_SECRET),
            ]);
            process.env.BANANA_DATABASE_URL = dbUrl;
            API_KEY = apiKey;
            SIGNING_SECRET = signingSecret;
        }
        await bananaStore.init();
        const persisted = await bananaStore.load();
        peeled = persisted.peeled;
        currentBananaId = persisted.bananaId;
        currentAssignedSubscriberId = persisted.assignedSubscriberId;
        if (currentAssignedSubscriberId) {
            const assignedRecord = await bananaStore.getSubscriber(currentAssignedSubscriberId);
            if (!assignedRecord) {
                currentAssignedSubscriberId = null;
                await bananaStore.setAssignedSubscriber(null);
            }
            else if (assignedRecord.status !== "assigned") {
                await bananaStore.setSubscriberStatus(assignedRecord.id, "assigned");
            }
        }
        if (peeled && currentBananaId) {
            console.log(`🔄 Restored peeled banana (id: ${currentBananaId}) from database.`);
            if (currentAssignedSubscriberId) {
                console.log("Re-notifying assigned subscriber %s about peeled banana %s after restore.", currentAssignedSubscriberId, currentBananaId);
                await bananaStore.setSubscriberStatus(currentAssignedSubscriberId, "assigned");
                await notifySubscribers("peeled", [currentAssignedSubscriberId]);
            }
            await assignBananaToNextSubscriber();
        }
    })();
    await initPromise;
}
async function routeRequest(event) {
    const method = event.requestContext.http.method.toUpperCase();
    const rawPath = normalizePath(event.rawPath ?? event.requestContext.http.path ?? "/");
    const requiresAuth = ["/subscribe", "/consume", "/unsubscribe", "/peel", "/unpeel"];
    if (requiresAuth.includes(rawPath) && !isAuthorized(event.headers)) {
        return jsonResponse(401, { error: "Missing or invalid API key" });
    }
    switch (`${method} ${rawPath}`) {
        case "POST /subscribe":
            return handleSubscribe(event);
        case "POST /unsubscribe":
            return handleUnsubscribe(event);
        case "POST /consume":
            return handleConsume(event);
        case "GET /status":
            return handleStatus();
        case "POST /peel":
            return handleManualPeelRequest();
        case "POST /unpeel":
            return handleManualUnpeelRequest();
        default:
            return jsonResponse(404, { error: "Not found" });
    }
}
async function handleSubscribe(event) {
    const payload = getJsonBody(event);
    const { callbackUrl, subscriberId } = payload;
    if (!callbackUrl || !isHttpUrl(callbackUrl)) {
        return jsonResponse(400, { error: "callbackUrl must be http/https" });
    }
    try {
        // 1) Verify webhook.
        // 2) Upsert subscriber as waiting.
        // 3) In the same transaction, try to assign a peeled banana (if one exists).
        // 4) After commit, notify if assigned.
        console.log("Subscribe request received: callbackUrl=%s subscriberId=%s", callbackUrl, subscriberId ?? "<new>");
        await verifyWebhook(callbackUrl);
        const resolvedSubscriberId = subscriberId ?? crypto.randomUUID();
        let assignedSubscriberId = null;
        let assignedBananaId = null;
        await bananaStore.withTransaction(async (client) => {
            const record = await bananaStore.upsertSubscriberTx({ id: resolvedSubscriberId, callbackUrl, status: "waiting" }, client);
            await bananaStore.resetSubscriberFailureTx(record.id, client);
            const bananaRow = await bananaStore.lockBanana(client);
            peeled = bananaRow.peeled;
            currentBananaId = bananaRow.banana_id;
            currentAssignedSubscriberId = bananaRow.assigned_subscriber_id;
            const assigned = await assignBananaToNextSubscriberTx(client, bananaRow);
            if (assigned) {
                assignedSubscriberId = assigned.id;
                assignedBananaId = currentBananaId;
            }
        });
        if (assignedSubscriberId && assignedBananaId) {
            await notifySubscribers("peeled", [assignedSubscriberId]);
        }
        console.log("Subscribe handled: subscriberId=%s peeled=%s bananaId=%s assignedTo=%s", resolvedSubscriberId, peeled, currentBananaId, currentAssignedSubscriberId);
        return jsonResponse(202, { ok: true, subscriberId: resolvedSubscriberId });
    }
    catch (error) {
        console.error("Subscribe failed:", error);
        return jsonResponse(400, { error: error.message });
    }
}
async function handleUnsubscribe(event) {
    const payload = getJsonBody(event);
    const { subscriberId } = payload;
    if (!subscriberId) {
        return jsonResponse(400, { error: "subscriberId is required" });
    }
    const record = await bananaStore.getSubscriber(subscriberId);
    if (!record) {
        return jsonResponse(404, { error: "Subscriber not found" });
    }
    await bananaStore.setSubscriberStatus(subscriberId, "idle");
    await bananaStore.resetSubscriberFailure(subscriberId);
    if (currentAssignedSubscriberId === subscriberId) {
        currentAssignedSubscriberId = null;
        await bananaStore.setAssignedSubscriber(null);
        await persistBananaState();
        await assignBananaToNextSubscriber();
    }
    return jsonResponse(204);
}
async function handleConsume(event) {
    // Eater confirms it ate the assigned banana. We validate bananaId + subscriberId
    // while holding a lock on the banana row, then reset to unpeeled/idle.
    const payload = getJsonBody(event);
    const { bananaId, subscriberId } = payload;
    if (!subscriberId || !bananaId) {
        return jsonResponse(400, { error: "bananaId and subscriberId are required" });
    }
    let valid = false;
    try {
        await bananaStore.withTransaction(async (client) => {
            const bananaRow = await bananaStore.lockBanana(client);
            peeled = bananaRow.peeled;
            currentBananaId = bananaRow.banana_id;
            currentAssignedSubscriberId = bananaRow.assigned_subscriber_id;
            console.log("Consume request: incoming bananaId=%s subscriberId=%s current bananaId=%s assignedTo=%s peeled=%s", bananaId, subscriberId, currentBananaId, currentAssignedSubscriberId, peeled);
            if (!peeled || !currentBananaId || bananaId !== currentBananaId) {
                throw new Error("409");
            }
            const subscriberRecord = await bananaStore.getSubscriberForUpdate(subscriberId, client);
            if (!subscriberRecord) {
                throw new Error("404");
            }
            if (currentAssignedSubscriberId !== subscriberId) {
                throw new Error("409");
            }
            peeled = false;
            currentBananaId = null;
            currentAssignedSubscriberId = null;
            await bananaStore.setBananaStateTx(client, {
                bananaId: null,
                peeled,
                assignedSubscriberId: null,
            });
            await bananaStore.setSubscriberStatusTx(client, subscriberId, "idle");
            await bananaStore.resetSubscriberFailureTx(subscriberId, client);
            valid = true;
        });
    }
    catch (error) {
        const code = error.message;
        if (code === "404") {
            return jsonResponse(404, { error: "Subscriber not found" });
        }
        if (code === "409") {
            return jsonResponse(409, { error: "Banana ID mismatch or already eaten" });
        }
        throw error;
    }
    if (!valid) {
        return jsonResponse(409, { error: "Invalid consume request" });
    }
    console.log("🍽️ Banana reported eaten. Restocking with an unpeeled banana.");
    return jsonResponse(204);
}
async function handleStatus() {
    // Lightweight health/status endpoint for debugging.
    const state = await bananaStore.load();
    peeled = state.peeled;
    currentBananaId = state.bananaId;
    currentAssignedSubscriberId = state.assignedSubscriberId;
    const activeSubscribers = await bananaStore.listSubscribers();
    return jsonResponse(200, {
        peeled: peeled,
        bananaId: currentBananaId,
        assignedSubscriberId: currentAssignedSubscriberId,
        subscribers: activeSubscribers.length,
        standState: deriveStandState(state),
    });
}
async function handleManualPeelRequest() {
    // Operator-facing peel; idempotent if already peeled.
    await handleManualPeel();
    return jsonResponse(202, { ok: true, bananaId: currentBananaId });
}
async function handleManualUnpeelRequest() {
    await handleManualUnpeel();
    return jsonResponse(202, { ok: true });
}
async function notifySubscribers(reason, targetSubscriberIds) {
    if (!targetSubscriberIds?.length) {
        return;
    }
    const targets = (await Promise.all(targetSubscriberIds.map(async (id) => {
        const record = await bananaStore.getSubscriber(id);
        return record;
    }))).filter((record) => Boolean(record));
    if (!targets.length) {
        return;
    }
    const payload = JSON.stringify({
        eventId: crypto.randomUUID(),
        bananaId: currentBananaId,
        peeled,
        reason,
        timestamp: new Date().toISOString(),
    });
    const results = await Promise.allSettled(targets.map((subscriber) => sendWebhook(subscriber, payload, reason)));
    const successes = results.filter((result) => result.status === "fulfilled").length;
    console.log("notifySubscribers: reason=%s bananaId=%s peeled=%s targets=%d successes=%d failures=%d", reason, currentBananaId, peeled, targets.length, successes, results.length - successes);
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length) {
        console.warn(`⚠️ Failed to reach ${failures.length} subscriber(s).`);
    }
}
async function sendWebhook(subscriber, payload, reason) {
    const maxAttempts = 3;
    let attempt = 0;
    while (attempt < maxAttempts) {
        attempt += 1;
        try {
            console.log("Sending webhook attempt %d/%d to %s", attempt, maxAttempts, subscriber.callbackUrl);
            const response = await fetch(subscriber.callbackUrl, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    [SIGNATURE_HEADER]: signPayload(payload),
                    [EVENT_HEADER]: reason,
                },
                body: payload,
            });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            console.log("Webhook success: subscriberId=%s status=%d reason=%s bananaId=%s attempt=%d", subscriber.id, response.status, reason, currentBananaId, attempt);
            await bananaStore.resetSubscriberFailure(subscriber.id);
            return;
        }
        catch (error) {
            if (attempt >= maxAttempts) {
                await handleWebhookFailure(subscriber, error);
                throw error;
            }
            console.warn("Webhook attempt %d for %s failed (%s). Retrying...", attempt, subscriber.callbackUrl, error.message);
            const delay = Math.pow(2, attempt) * 200;
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
    }
}
async function registerSubscriber(id, callbackUrl) {
    const record = await bananaStore.upsertSubscriber({
        id,
        callbackUrl,
        status: "waiting",
    });
    await bananaStore.resetSubscriberFailure(record.id);
    return record.id;
}
async function assignBananaToNextSubscriber() {
    // Public helper that wraps the transactional assignment and handles webhook afterwards.
    await bananaStore.withTransaction(async (client) => {
        const bananaRow = await bananaStore.lockBanana(client);
        peeled = bananaRow.peeled;
        currentBananaId = bananaRow.banana_id;
        currentAssignedSubscriberId = bananaRow.assigned_subscriber_id;
        const assigned = await assignBananaToNextSubscriberTx(client, bananaRow);
        if (assigned) {
            lastAssignedSubscriberForNotify = assigned.id;
        }
    });
    if (lastAssignedSubscriberForNotify && currentBananaId) {
        const target = lastAssignedSubscriberForNotify;
        lastAssignedSubscriberForNotify = null;
        await notifySubscribers("peeled", [target]);
    }
}
async function assignBananaToNextSubscriberTx(client, bananaRow) {
    // This is the only place assignment is allowed. Must be called inside a tx with banana locked.
    if (!bananaRow.peeled || !bananaRow.banana_id) {
        return null;
    }
    if (bananaRow.assigned_subscriber_id) {
        return null;
    }
    const next = await bananaStore.selectNextWaitingSubscriber(client);
    if (!next) {
        return null;
    }
    await bananaStore.setBananaStateTx(client, {
        bananaId: bananaRow.banana_id,
        peeled: true,
        assignedSubscriberId: next.id,
    });
    await bananaStore.setSubscriberStatusTx(client, next.id, "assigned");
    currentAssignedSubscriberId = next.id;
    console.log("Assigned banana %s to subscriber %s", bananaRow.banana_id, next.id);
    return next;
}
async function notifyIfAlreadyAssigned(subscriberId) {
    // If a caller thinks they should already have the banana, revalidate under lock and
    // optionally re-notify them.
    let shouldNotify = false;
    await bananaStore.withTransaction(async (client) => {
        const persisted = await bananaStore.lockBanana(client);
        peeled = persisted.peeled;
        currentBananaId = persisted.banana_id;
        currentAssignedSubscriberId = persisted.assigned_subscriber_id;
        if (peeled && currentBananaId && !currentAssignedSubscriberId) {
            const subscriberRecord = await bananaStore.getSubscriberForUpdate(subscriberId, client);
            if (!subscriberRecord || subscriberRecord.status !== "waiting") {
                return;
            }
            const waiting = await bananaStore.selectNextWaitingSubscriber(client);
            if (!waiting || waiting.id !== subscriberId) {
                return;
            }
            await bananaStore.setBananaStateTx(client, {
                bananaId: currentBananaId,
                peeled,
                assignedSubscriberId: subscriberId,
            });
            await bananaStore.setSubscriberStatusTx(client, subscriberId, "assigned");
            currentAssignedSubscriberId = subscriberId;
            shouldNotify = true;
            return;
        }
        if (peeled && currentBananaId && currentAssignedSubscriberId === subscriberId) {
            await bananaStore.setSubscriberStatusTx(client, subscriberId, "assigned");
            shouldNotify = true;
        }
    });
    if (shouldNotify && currentBananaId) {
        await notifySubscribers("peeled", [subscriberId]);
        return true;
    }
    return false;
}
async function handleManualPeel() {
    let assignedSubscriber = null;
    let alreadyPeeledId = null;
    await bananaStore.withTransaction(async (client) => {
        const bananaRow = await bananaStore.lockBanana(client);
        if (bananaRow.peeled && bananaRow.banana_id) {
            // Idempotent peel: return the existing peeled banana without re-notifying.
            alreadyPeeledId = bananaRow.banana_id;
            peeled = true;
            currentBananaId = bananaRow.banana_id;
            currentAssignedSubscriberId = bananaRow.assigned_subscriber_id;
            console.log("⚠️ Banana already peeled. Waiting for someone to eat it. bananaId=%s assignedTo=%s", currentBananaId, currentAssignedSubscriberId);
            return;
        }
        peeled = true;
        currentBananaId = crypto.randomUUID();
        await bananaStore.setBananaStateTx(client, {
            bananaId: currentBananaId,
            peeled,
            assignedSubscriberId: null,
        });
        const assigned = await assignBananaToNextSubscriberTx(client, {
            banana_id: currentBananaId,
            peeled,
            assigned_subscriber_id: null,
        });
        if (assigned) {
            assignedSubscriber = assigned.id;
            currentAssignedSubscriberId = assigned.id;
        }
    });
    if (alreadyPeeledId) {
        return;
    }
    console.log(`✅ Banana peeled! (id: ${currentBananaId})`);
    if (assignedSubscriber) {
        await notifySubscribers("peeled", [assignedSubscriber]);
    }
}
async function handleManualUnpeel() {
    if (!peeled) {
        console.log("ℹ️ Banana already unpeeled.");
        return;
    }
    await bananaStore.withTransaction(async (client) => {
        peeled = false;
        currentBananaId = null;
        if (currentAssignedSubscriberId) {
            await bananaStore.setSubscriberStatusTx(client, currentAssignedSubscriberId, "waiting");
            currentAssignedSubscriberId = null;
        }
        await bananaStore.setBananaStateTx(client, {
            bananaId: null,
            peeled: false,
            assignedSubscriberId: null,
        });
    });
    console.log("❌ Banana returned to unpeeled state.");
}
async function persistBananaState() {
    try {
        await bananaStore.save({
            bananaId: currentBananaId,
            peeled,
            assignedSubscriberId: currentAssignedSubscriberId,
        });
    }
    catch (error) {
        console.error("Failed to persist banana state:", error);
    }
}
async function handleWebhookFailure(subscriber, error) {
    const message = error.message ?? "";
    await bananaStore.incrementSubscriberFailure(subscriber.id);
    const updatedRecord = await bananaStore.getSubscriber(subscriber.id);
    const failureCount = updatedRecord?.failureCount ?? 0;
    console.error(`🚫 Webhook to ${subscriber.callbackUrl} failed:`, error);
    const wasAssigned = currentAssignedSubscriberId === subscriber.id;
    const isServerError = message.includes("HTTP 500");
    if (wasAssigned && !isServerError) {
        currentAssignedSubscriberId = null;
        await bananaStore.setAssignedSubscriber(null);
    }
    if (!isServerError) {
        await bananaStore.setSubscriberStatus(subscriber.id, "idle");
        await assignBananaToNextSubscriber();
    }
    if (failureCount >= MAX_FAILURES) {
        console.warn(`Removing subscriber ${subscriber.callbackUrl} after repeated failures.`);
        await bananaStore.removeSubscriber(subscriber.id);
    }
}
function isAuthorized(headers = {}) {
    const candidate = headers["x-api-key"] ??
        headers["X-Api-Key"] ??
        headers["X-API-Key"] ??
        headers["x-apikey"];
    return candidate && API_KEY && timingSafeEqual(Buffer.from(candidate), Buffer.from(API_KEY));
}
function signPayload(payload) {
    if (!SIGNING_SECRET) {
        throw new Error("Signing secret not configured");
    }
    return crypto.createHmac("sha256", SIGNING_SECRET).update(payload).digest("hex");
}
async function verifyWebhook(callbackUrl) {
    const payload = JSON.stringify({
        id: crypto.randomUUID(),
        reason: "challenge",
        challenge: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
    });
    const response = await fetch(callbackUrl, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            [SIGNATURE_HEADER]: signPayload(payload),
            [EVENT_HEADER]: "challenge",
        },
        body: payload,
    });
    if (!response.ok) {
        throw new Error(`Callback verification failed: HTTP ${response.status}`);
    }
}
function getJsonBody(event) {
    if (!event.body) {
        return {};
    }
    const decoded = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString() : event.body;
    return decoded ? JSON.parse(decoded) : {};
}
function jsonResponse(statusCode, body) {
    return {
        statusCode,
        headers: { "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
    };
}
function normalizePath(path) {
    if (!path.startsWith("/"))
        return `/${path}`;
    return path.replace(/\/{2,}/g, "/");
}
async function fetchParameter(name) {
    const command = new GetParameterCommand({ Name: name, WithDecryption: true });
    const { Parameter } = await ssmClient.send(command);
    if (!Parameter?.Value) {
        throw new Error(`Parameter ${name} not found`);
    }
    return Parameter.Value;
}
function timingSafeEqual(a, b) {
    if (a.length !== b.length) {
        return false;
    }
    return crypto.timingSafeEqual(a, b);
}
function isHttpUrl(value) {
    try {
        const parsed = new URL(value);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
    }
    catch {
        return false;
    }
}
function deriveStandState(state) {
    if (!state.peeled && !state.bananaId) {
        return "idle";
    }
    if (state.peeled && state.bananaId && !state.assignedSubscriberId) {
        return "peeledUnassigned";
    }
    if (state.peeled && state.bananaId && state.assignedSubscriberId) {
        return "peeledAssigned";
    }
    return "waitingForPeel";
}
//# sourceMappingURL=remote-banana.js.map