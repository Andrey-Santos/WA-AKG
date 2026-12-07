import type { AnyMessageContent } from "@whiskeysockets/baileys";
import { prisma } from "@/lib/prisma";
import { waManager } from "@/modules/whatsapp/manager";
import { logError } from "@/lib/error-log";

const DEFAULT_MIN_DELAY_MS = 10_000;
const DEFAULT_MAX_DELAY_MS = 30_000;
// Anti-ban limits: long pause every BATCH_SIZE sends, hard cap per rolling hour
const BATCH_SIZE = 20;
const BATCH_PAUSE_MIN_MS = 120_000;
const BATCH_PAUSE_MAX_MS = 300_000;
const MAX_PER_HOUR = 100;
const HOUR_MS = 3_600_000;

// One AbortController per running broadcast; globalThis so dev hot reloads don't lose them
const runners: Map<string, AbortController> = ((globalThis as any).__broadcastRunners ??= new Map());

export const isBroadcastRunning = (id: string) => runners.has(id);

/** Asks a running broadcast to stop (the current send finishes, nothing else goes out). */
export function stopBroadcast(id: string): boolean {
    const ctrl = runners.get(id);
    if (!ctrl) return false;
    ctrl.abort();
    return true;
}

/** Called on server start: a broadcast left "running" lost its loop with the restart, so it becomes resumable. */
export async function markInterruptedBroadcasts() {
    await prisma.broadcastLog.updateMany({
        where: { status: "running" },
        data: { status: "cancelled", completedAt: new Date() },
    });
}

/** Starts (or resumes) a broadcast in the background: sends to every recipient still "pending". */
export function startBroadcast(broadcastId: string): boolean {
    if (runners.has(broadcastId)) return false;
    const ctrl = new AbortController();
    runners.set(broadcastId, ctrl);
    run(broadcastId, ctrl.signal)
        .catch((e) => console.error(`Broadcast ${broadcastId} crashed`, e))
        .finally(() => runners.delete(broadcastId));
    return true;
}

// Session-level failures (socket down), not the recipient's fault: pause instead of marking contacts as failed
const isConnectionError = (msg: string) => /connection (closed|failure|lost)|session not ready|timed out/i.test(msg);

const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        const t = setTimeout(done, ms);
        function done() {
            clearTimeout(t);
            signal.removeEventListener("abort", done);
            resolve();
        }
        signal.addEventListener("abort", done);
    });

async function run(broadcastId: string, signal: AbortSignal) {
    const log = await prisma.broadcastLog.findUnique({
        where: { id: broadcastId },
        include: { recipients: { where: { status: "pending" }, orderBy: { id: "asc" } } },
    });
    if (!log) return;

    const { sessionId, message, antiBan, total } = log;
    const instance = waManager.getInstance(sessionId);
    const io = (global as any).io;
    const emit = (data: Record<string, unknown>) => io?.to(sessionId).emit("broadcast.progress", { broadcastId, total, ...data });

    // @Nome (case-insensitive) is replaced by the recipient's name; empty if none was given
    const hasNameTag = /@nome\b/i.test(message);
    const buildContent = (name: string): AnyMessageContent => {
        if (!hasNameTag) return { text: message };
        const text = message.replace(/@nome\b/gi, () => name);
        // Without a name, avoid leaving double spaces like "Hi , how are you"
        return { text: name ? text : text.replace(/[ \t]{2,}/g, " ").replace(/ ([,.!?])/g, "$1").trim() };
    };

    let sent = log.sent;
    let failed = log.failed;
    const errors: { jid: string; error: string }[] = [];

    // On resume, sends from the last hour still count toward the hourly cap
    const recent = await prisma.broadcastRecipient.findMany({
        where: { broadcastLogId: broadcastId, status: "sent", sentAt: { gte: new Date(Date.now() - HOUR_MS) } },
        select: { sentAt: true },
        orderBy: { sentAt: "asc" },
    });
    const sendTimes: number[] = recent.map((r) => r.sentAt!.getTime());

    emit({ status: "running", sent, failed, current: null, progress: Math.round(((sent + failed) / total) * 100), startedAt: log.startedAt.toISOString() });

    const pending = log.recipients;
    let interrupted = false;
    for (let i = 0; i < pending.length; i++) {
        if (signal.aborted) break;
        const { jid, name } = pending[i];

        // Hourly cap: wait until the oldest send leaves the rolling hour
        while (sendTimes.length && Date.now() - sendTimes[0] >= HOUR_MS) sendTimes.shift();
        if (antiBan && sendTimes.length >= MAX_PER_HOUR) {
            await sleep(sendTimes[0] + HOUR_MS - Date.now() + 1000, signal);
            if (signal.aborted) break;
            sendTimes.shift();
        }
        sendTimes.push(Date.now());

        try {
            if (!instance?.socket) throw new Error("Session not ready");
            // Resolve the real WhatsApp JID first: sendMessage "succeeds" even for numbers that
            // don't exist (e.g. BR numbers with a wrong 9th digit), so check and use the canonical JID.
            let targetJid = jid;
            if (jid.endsWith("@s.whatsapp.net")) {
                let lookup: { jid: string; exists?: boolean } | undefined;
                try {
                    [lookup] = (await instance.socket.onWhatsApp(jid)) ?? [];
                } catch (lookupErr) {
                    console.warn(`onWhatsApp lookup failed for ${jid}, sending as-is`, lookupErr);
                }
                if (lookup && !lookup.exists) throw new Error("Number is not on WhatsApp");
                if (lookup?.jid) targetJid = lookup.jid;
            }

            await instance.socket.sendMessage(targetJid, buildContent(name ?? ""));
            sent++;
            await prisma.broadcastRecipient.updateMany({
                where: { broadcastLogId: broadcastId, jid },
                data: { status: "sent", sentAt: new Date() },
            });
        } catch (e: any) {
            const error = e.message || "Unknown error";
            if (isConnectionError(error)) {
                // Keep this contact (and the rest) pending so "Resume" sends them once the session is back
                await logError({ sessionId, source: "BROADCAST", refLabel: broadcastId, target: jid, message: `Paused: ${error}` });
                interrupted = true;
                break;
            }
            failed++;
            errors.push({ jid, error });
            console.error(`Failed to send broadcast to ${jid}`, e);
            await logError({ sessionId, source: "BROADCAST", refLabel: broadcastId, target: jid, message: error });
            await prisma.broadcastRecipient.updateMany({
                where: { broadcastLogId: broadcastId, jid },
                data: { status: "failed", error },
            });
        }

        await prisma.broadcastLog.update({ where: { id: broadcastId }, data: { sent, failed } });
        emit({ status: "running", sent, failed, current: jid, progress: Math.round(((sent + failed) / total) * 100) });

        // Delay between sends
        if (i < pending.length - 1) {
            // No delay stored (0): random 10-30s (anti-ban default). Custom delay: base + up to 50% jitter.
            const delay = log.delay;
            const randomDelay = delay > 0
                ? delay + Math.floor(Math.random() * (delay * 0.5))
                : DEFAULT_MIN_DELAY_MS + Math.floor(Math.random() * (DEFAULT_MAX_DELAY_MS - DEFAULT_MIN_DELAY_MS));
            const batchPause = antiBan && (i + 1) % BATCH_SIZE === 0
                ? BATCH_PAUSE_MIN_MS + Math.floor(Math.random() * (BATCH_PAUSE_MAX_MS - BATCH_PAUSE_MIN_MS))
                : 0;
            await sleep(randomDelay + batchPause, signal);
        }
    }

    const cancelled = signal.aborted || interrupted;
    const status = cancelled ? "cancelled" : "completed";
    await prisma.broadcastLog.update({ where: { id: broadcastId }, data: { status, sent, failed, completedAt: new Date() } });
    emit({ status, sent, failed, errors, progress: Math.round(((sent + failed) / total) * 100), completedAt: new Date().toISOString() });
    console.log(`Broadcast ${broadcastId} ${status}: ${sent} sent, ${failed} failed out of ${total}`);
}
