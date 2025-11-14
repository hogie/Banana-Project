// remote-banana.ts
// Acts as the banana stand: accepts webhook registrations, verifies them, and
// notifies subscribers whenever the banana is peeled/unpeeled locally.
import * as http from "http";
import * as crypto from "node:crypto";
import fetch from "node-fetch";
import { createBananaStore } from "./db.js";
let peeled = false;
let currentBananaId = null;
let currentAssignedSubscriberId = null;
const MAX_FAILURES = 3;
const API_KEY = process.env.BANANA_API_KEY ?? "banana-secret";
const SIGNING_SECRET = process.env.BANANA_SIGNING_SECRET ?? API_KEY;
const SIGNATURE_HEADER = "x-banana-signature";
const EVENT_HEADER = "x-banana-event";
const bananaStore = createBananaStore();
// --- HTTP server ---
// Banana stand accepts subscriptions and shares state via HTTP.
// All endpoints are intentionally small so the flow is easy to follow.
const server = http.createServer(async (req, res) => {
    const { method } = req;
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (method === "POST" && path === "/subscribe") {
        if (!isAuthorized(req)) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Missing or invalid API key" }));
            return;
        }
        const body = await readBody(req);
        try {
            const { callbackUrl, subscriberId } = JSON.parse(body ?? "{}");
            if (!callbackUrl || !isHttpUrl(callbackUrl)) {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "callbackUrl must be http/https" }));
                return;
            }
            await verifyWebhook(callbackUrl);
            const resolvedSubscriberId = await registerSubscriber(subscriberId ?? crypto.randomUUID(), callbackUrl);
            console.log(`🙋 Received banana request from ${callbackUrl} (id: ${resolvedSubscriberId})`);
            res.writeHead(202, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, subscriberId: resolvedSubscriberId }));
            void notifySubscribers("subscription", [resolvedSubscriberId]);
            void assignBananaToNextSubscriber();
        }
        catch (error) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: error.message }));
        }
        return;
    }
    if (method === "POST" && path === "/unsubscribe") {
        if (!isAuthorized(req)) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Missing or invalid API key" }));
            return;
        }
        const body = await readBody(req);
        try {
            const { subscriberId } = JSON.parse(body ?? "{}");
            if (!subscriberId || typeof subscriberId !== "string") {
                res.writeHead(400, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "subscriberId is required" }));
                return;
            }
            const record = await bananaStore.getSubscriber(subscriberId);
            if (!record) {
                res.writeHead(404, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ error: "Subscriber not found" }));
                return;
            }
            await bananaStore.setSubscriberStatus(subscriberId, "idle");
            await bananaStore.resetSubscriberFailure(subscriberId);
            if (currentAssignedSubscriberId === subscriberId) {
                currentAssignedSubscriberId = null;
                await bananaStore.setAssignedSubscriber(null);
                await persistBananaState();
                void assignBananaToNextSubscriber();
            }
            res.writeHead(204).end();
        }
        catch (error) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: error.message }));
        }
        return;
    }
    if (method === "POST" && path === "/consume") {
        if (!isAuthorized(req)) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Missing or invalid API key" }));
            return;
        }
        if (!peeled || !currentBananaId) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "No peeled banana to consume" }));
            return;
        }
        const body = await readBody(req);
        let bananaId;
        let subscriberId;
        try {
            ({ bananaId, subscriberId } = JSON.parse(body ?? "{}"));
        }
        catch (error) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Invalid JSON body" }));
            return;
        }
        if (!subscriberId || typeof subscriberId !== "string") {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "subscriberId is required" }));
            return;
        }
        const subscriberRecord = await bananaStore.getSubscriber(subscriberId);
        if (!subscriberRecord) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Subscriber not found" }));
            return;
        }
        if (bananaId !== currentBananaId) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Banana ID mismatch or already eaten" }));
            return;
        }
        peeled = false;
        currentBananaId = null;
        currentAssignedSubscriberId = null;
        console.log("🍽️ Banana reported eaten. Restocking with an unpeeled banana.");
        await bananaStore.setSubscriberStatus(subscriberId, "idle");
        await bananaStore.resetSubscriberFailure(subscriberId);
        await bananaStore.setAssignedSubscriber(null);
        await persistBananaState();
        res.writeHead(204).end();
        return;
    }
    if (method === "GET" && path === "/status") {
        const activeSubscribers = await bananaStore.listSubscribers();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ peeled, subscribers: activeSubscribers.length }));
        return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
});
async function bootstrap() {
    try {
        await bananaStore.init();
        const persisted = await bananaStore.load();
        peeled = persisted.peeled;
        currentBananaId = persisted.bananaId;
        currentAssignedSubscriberId = persisted.assignedSubscriberId;
        if (currentAssignedSubscriberId) {
            const assignedRecord = await bananaStore.getSubscriber(currentAssignedSubscriberId);
            if (!assignedRecord || assignedRecord.status !== "assigned") {
                currentAssignedSubscriberId = null;
                await bananaStore.setAssignedSubscriber(null);
            }
        }
        if (peeled && currentBananaId) {
            console.log(`🔄 Restored peeled banana (id: ${currentBananaId}) from database.`);
            await assignBananaToNextSubscriber();
        }
        server.listen(3000, () => {
            console.log("🍌 Banana service running on http://localhost:3000");
            console.log("POST your webhook URL to /subscribe with x-api-key header");
            console.log("Press 'p' to peel, any other key to unpeel.");
        });
    }
    catch (error) {
        console.error("Failed to start banana stand:", error);
        process.exit(1);
    }
}
void bootstrap();
// --- Keyboard input --- drives banana state locally.
// "p" marks the banana peeled; anything else (besides Ctrl+C) unpeels it.
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.setEncoding("utf8");
process.stdin.on("data", (key) => {
    if (key.toLowerCase() === "p") {
        void handleManualPeel();
    }
    else if (key === "\x03") {
        console.log("\n👋 Shutting down banana service.");
        void shutdown();
    }
    else {
        void handleManualUnpeel();
    }
});
// Fan out current banana state to every subscriber.
// The payload includes basic metadata we could expand later (reason/timestamp).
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
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length) {
        console.warn(`⚠️ Failed to reach ${failures.length} subscriber(s).`);
    }
}
// POST the payload to the subscriber and track transient failures.
// A successful response resets its failure counter; otherwise we increment it.
async function sendWebhook(subscriber, payload, reason) {
    try {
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
        await bananaStore.resetSubscriberFailure(subscriber.id);
    }
    catch (error) {
        await bananaStore.incrementSubscriberFailure(subscriber.id);
        const updatedRecord = await bananaStore.getSubscriber(subscriber.id);
        const failureCount = updatedRecord?.failureCount ?? 0;
        console.error(`🚫 Webhook to ${subscriber.callbackUrl} failed:`, error);
        if (currentAssignedSubscriberId === subscriber.id) {
            currentAssignedSubscriberId = null;
            await bananaStore.setAssignedSubscriber(null);
        }
        await bananaStore.setSubscriberStatus(subscriber.id, "idle");
        await assignBananaToNextSubscriber();
        if (failureCount >= MAX_FAILURES) {
            console.warn(`Removing subscriber ${subscriber.callbackUrl} after repeated failures.`);
            await bananaStore.removeSubscriber(subscriber.id);
        }
        throw error;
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
    if (!peeled || !currentBananaId || currentAssignedSubscriberId) {
        return;
    }
    const waitingList = await bananaStore.listSubscribers("waiting");
    const next = waitingList[0];
    if (!next) {
        return;
    }
    currentAssignedSubscriberId = next.id;
    await bananaStore.setSubscriberStatus(next.id, "assigned");
    await bananaStore.setAssignedSubscriber(next.id);
    await persistBananaState();
    await notifySubscribers("peeled", [next.id]);
}
async function handleManualPeel() {
    if (peeled) {
        console.log("⚠️ Banana already peeled. Waiting for someone to eat it.");
        return;
    }
    peeled = true;
    currentBananaId = crypto.randomUUID();
    console.log(`✅ Banana peeled! (id: ${currentBananaId})`);
    await persistBananaState();
    await assignBananaToNextSubscriber();
}
async function handleManualUnpeel() {
    if (!peeled) {
        console.log("ℹ️ Banana already unpeeled.");
        return;
    }
    peeled = false;
    currentBananaId = null;
    console.log("❌ Banana returned to unpeeled state.");
    if (currentAssignedSubscriberId) {
        await bananaStore.setSubscriberStatus(currentAssignedSubscriberId, "waiting");
        currentAssignedSubscriberId = null;
        await bananaStore.setAssignedSubscriber(null);
    }
    await persistBananaState();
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
async function shutdown(code = 0) {
    try {
        await bananaStore.close();
    }
    catch (error) {
        console.error("Failed to close database connection:", error);
    }
    finally {
        process.exit(code);
    }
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
function isAuthorized(req) {
    const providedKey = req.headers["x-api-key"];
    if (typeof providedKey !== "string" || providedKey.length !== API_KEY.length) {
        return false;
    }
    return crypto.timingSafeEqual(Buffer.from(providedKey), Buffer.from(API_KEY ?? ""));
}
// Fire a signed challenge payload at the callback URL to make sure the
// endpoint is up before we add it to the subscriber list.
async function verifyWebhook(callbackUrl) {
    const challengePayload = JSON.stringify({
        id: crypto.randomUUID(),
        reason: "challenge",
        challenge: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
    });
    const response = await fetch(callbackUrl, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            [SIGNATURE_HEADER]: signPayload(challengePayload),
            [EVENT_HEADER]: "challenge",
        },
        body: challengePayload,
    });
    if (!response.ok) {
        throw new Error(`Callback verification failed: HTTP ${response.status}`);
    }
}
function signPayload(payload) {
    return crypto.createHmac("sha256", SIGNING_SECRET).update(payload).digest("hex");
}
// Utility: slurp the entire request body into a string.
function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req
            .on("data", (chunk) => chunks.push(Buffer.from(chunk)))
            .on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
            .on("error", reject);
    });
}
//# sourceMappingURL=remote-banana.js.map