// index.ts
// Represents the banana eater: exposes a webhook endpoint locally,
// verifies signed notifications from the banana stand, and re-subscribes
// automatically if the feed goes quiet.
import * as http from "http";
import * as crypto from "node:crypto";
import fetch from "node-fetch";
import { createEaterStore } from "./db.js";
// Don't forget to start the database: 
// brew services start postgresql@16
const BANANA_SERVER = process.env.BANANA_SERVER ?? "http://localhost:3000";
const CALLBACK_PORT = Number(process.env.EATER_PORT ?? 4000);
const CALLBACK_PATH = "/banana-ready";
const CALLBACK_URL = `http://localhost:${CALLBACK_PORT}${CALLBACK_PATH}`;
const API_KEY = process.env.BANANA_API_KEY ?? "banana-secret";
const SIGNING_SECRET = process.env.BANANA_SIGNING_SECRET ?? API_KEY;
const SIGNATURE_HEADER = "x-banana-signature";
const EVENT_HEADER = "x-banana-event";
const STALE_AFTER_MS = 15000;
const WATCHDOG_INTERVAL_MS = 5000;
const BASE_RETRY_MS = 3000;
const MAX_RETRY_MS = 30000;
let banana = "idle";
let lastUpdate = Date.now();
let watchdogTimer = null;
let subscriptionRetryAttempt = 0;
let waitingForBanana = false;
let isSubscribed = false;
let currentBananaId = null;
let subscriberId = null;
const eaterStore = createEaterStore();
console.log("🍌 Waiting for banana updates via webhook...");
// Tiny HTTP listener that receives banana-ready webhooks.
// Keeping it in-process avoids needing Express for the demo.
const webhookServer = http.createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method === "POST" && path === CALLBACK_PATH) {
        const rawBody = await readBody(req);
        if (!isValidSignature(req.headers[SIGNATURE_HEADER], rawBody)) {
            console.error("❌ Rejected webhook with invalid signature");
            res.writeHead(401).end();
            return;
        }
        try {
            const payload = JSON.parse(rawBody ?? "{}");
            const reason = (typeof req.headers[EVENT_HEADER] === "string"
                ? req.headers[EVENT_HEADER]
                : undefined) ?? payload.reason ?? "unknown";
            await handleBananaUpdate(payload, reason);
            res.writeHead(204).end();
        }
        catch (error) {
            console.error("Invalid webhook payload:", error);
            res.writeHead(400).end();
        }
        return;
    }
    res.writeHead(404).end();
});
async function bootstrap() {
    try {
        await eaterStore.init();
        const savedState = await eaterStore.load();
        banana = savedState.status;
        waitingForBanana = savedState.waiting;
        currentBananaId = savedState.bananaId;
        subscriberId = savedState.subscriberId;
        webhookServer.listen(CALLBACK_PORT, () => {
            console.log(`📬 Listening for webhooks on ${CALLBACK_URL}`);
            console.log("🔑 Press 'e' to request a banana. Ctrl+C to quit.");
            startKeyboardListener();
            if (waitingForBanana) {
                console.log("🔁 Resuming pending banana request after restart.");
                ensureWatchdog();
                void subscribeForBananas();
            }
        });
    }
    catch (error) {
        console.error("Failed to start banana eater:", error);
        process.exit(1);
    }
}
void bootstrap();
function startKeyboardListener() {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (key) => {
        if (key === "\x03") {
            console.log("\n👋 Banana eater shutting down.");
            void cleanupAndExit();
            return;
        }
        if (key.trim().toLowerCase() === "e") {
            void requestBanana();
        }
    });
}
async function requestBanana() {
    if (waitingForBanana) {
        console.log("🤚 Already waiting for banana updates.");
        return;
    }
    waitingForBanana = true;
    banana = "waiting";
    currentBananaId = null;
    subscriptionRetryAttempt = 0;
    lastUpdate = Date.now();
    console.log("🙋 Requesting banana from the stand...");
    await persistEaterState();
    ensureWatchdog();
    void subscribeForBananas();
}
function ensureWatchdog() {
    if (!watchdogTimer) {
        watchdogTimer = setInterval(checkSubscriptionFreshness, WATCHDOG_INTERVAL_MS);
    }
}
function stopWatchdog() {
    if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
    }
}
// Register (and re-register on failure) with the banana stand.
// A resilient client would persist the subscription, but retries suffice here.
async function subscribeForBananas() {
    if (!waitingForBanana) {
        return;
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
        if (!response.ok) {
            throw new Error(`Subscription failed with status ${response.status}`);
        }
        const payload = (await response
            .json()
            .catch(() => ({})));
        if (payload?.subscriberId && payload.subscriberId !== subscriberId) {
            subscriberId = payload.subscriberId;
        }
        console.log("📝 Registered for banana updates.");
        subscriptionRetryAttempt = 0;
        isSubscribed = true;
        await persistEaterState();
    }
    catch (error) {
        subscriptionRetryAttempt += 1;
        const delay = Math.min(BASE_RETRY_MS * 2 ** (subscriptionRetryAttempt - 1), MAX_RETRY_MS);
        console.warn(`Could not subscribe for banana updates (attempt ${subscriptionRetryAttempt}): ${describeError(error)}. Retrying in ${Math.round(delay / 1000)}s.`);
        setTimeout(() => void subscribeForBananas(), delay);
    }
}
// React to webhook payloads about peel state.
// Once we eat the banana we stop listening; otherwise we stay subscribed.
async function handleBananaUpdate(payload, reason) {
    const peeled = Boolean(payload?.peeled);
    const bananaId = typeof payload?.bananaId === "string" ? payload.bananaId : null;
    lastUpdate = Date.now();
    if (reason === "challenge") {
        console.log("🔐 Challenge acknowledged from banana stand.");
        return;
    }
    if (reason === "subscription") {
        isSubscribed = true;
        if (bananaId) {
            currentBananaId = bananaId;
        }
        console.log(`ℹ️ Subscription confirmed. Current banana status: ${peeled ? "peeled" : "unpeeled"}.`);
        await persistEaterState();
        if (peeled && waitingForBanana) {
            console.log("🍽️ Banana was already peeled — eating immediately.");
            await completeBanana(bananaId);
        }
        return;
    }
    if (!waitingForBanana && reason !== "restocked") {
        console.log("ℹ️ Ignoring banana update because no eater is waiting.");
        return;
    }
    if (peeled && banana !== "eaten") {
        await completeBanana(bananaId);
    }
    else if (!peeled) {
        banana = waitingForBanana ? "waiting" : "idle";
        if (reason === "restocked") {
            currentBananaId = null;
            console.log("🍌 Banana stand restocked. Ready for another order.");
        }
        else {
            console.log("🥴 Eater: banana is not ready yet.");
        }
        await persistEaterState();
    }
    else {
        console.log("🙃 Duplicate banana-ready notification ignored.");
    }
}
function checkSubscriptionFreshness() {
    if (!waitingForBanana || !isSubscribed) {
        return;
    }
    const idleFor = Date.now() - lastUpdate;
    if (idleFor < STALE_AFTER_MS) {
        return;
    }
    console.warn(`⏰ No webhook activity for ${Math.round(idleFor / 1000)}s — refreshing subscription.`);
    void subscribeForBananas();
    lastUpdate = Date.now();
}
async function cleanupAndExit() {
    stopWatchdog();
    waitingForBanana = false;
    isSubscribed = false;
    await persistEaterState();
    await unsubscribe();
    await new Promise((resolve) => {
        webhookServer.close(() => resolve());
    });
    await eaterStore.close();
    process.exit();
}
async function completeBanana(bananaId) {
    if (bananaId) {
        currentBananaId = bananaId;
    }
    console.log("😋 Eater: banana was peeled — now eaten!");
    waitingForBanana = false;
    isSubscribed = false;
    banana = "idle";
    stopWatchdog();
    await persistEaterState();
    await reportBananaEaten();
    console.log("🕹️ Press 'e' when you want another banana.");
}
// Utility: collect and decode JSON request bodies.
function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req
            .on("data", (chunk) => chunks.push(Buffer.from(chunk)))
            .on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
            .on("error", reject);
    });
}
function isValidSignature(signatureHeader, body) {
    if (typeof signatureHeader !== "string") {
        return false;
    }
    const expected = signPayload(body);
    if (signatureHeader.length !== expected.length) {
        return false;
    }
    try {
        return crypto.timingSafeEqual(Buffer.from(signatureHeader), Buffer.from(expected));
    }
    catch {
        return false;
    }
}
function signPayload(payload) {
    return crypto.createHmac("sha256", SIGNING_SECRET).update(payload).digest("hex");
}
function describeError(error) {
    if (error instanceof Error) {
        return error.message;
    }
    return String(error);
}
async function reportBananaEaten() {
    if (!currentBananaId) {
        console.warn("⚠️ Missing bananaId; cannot send consumption receipt.");
        return;
    }
    if (!subscriberId) {
        console.warn("⚠️ Missing subscriberId; cannot send consumption receipt.");
        return;
    }
    try {
        const response = await fetch(`${BANANA_SERVER}/consume`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "x-api-key": API_KEY,
            },
            body: JSON.stringify({ bananaId: currentBananaId, subscriberId }),
        });
        if (!response.ok) {
            throw new Error(`Consume notification failed: HTTP ${response.status}`);
        }
        console.log("🐒🍌 Banana was eaten!");
        console.log("📣 Told the banana stand the banana was eaten. Waiting for restock...");
    }
    catch (error) {
        console.error("Could not report banana consumption:", describeError(error));
    }
}
async function unsubscribe() {
    if (!subscriberId) {
        return;
    }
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
        console.error("Failed to unsubscribe cleanly:", describeError(error));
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
    }
    catch (error) {
        console.error("Failed to persist eater state:", error);
    }
}
//# sourceMappingURL=index.js.map