import cron from "node-cron";
import cronParser from "cron-parser";
import { prisma } from "@/lib/prisma";
import { waManager } from "@/modules/whatsapp/manager";
import { logger } from "./logger";
// Next due time kept in memory so an idle minute costs no DB query (lets Neon autosuspend).
// undefined = unknown (query once), null = nothing pending. globalThis: API routes use a separate module copy.
// SCHEDULER_SMART_POLL=false restores the old behaviour (query the DB every minute).
const smartPoll = process.env.SCHEDULER_SMART_POLL !== "false";
const sched: { nextDue?: Date | null } = ((globalThis as any).__schedState ??= {});

/** Call after creating/updating/deleting a scheduled message so the next tick re-reads the DB. */
export function invalidateScheduler() {
    sched.nextDue = undefined;
}

async function refreshNextDue() {
    const next = await prisma.scheduledMessage.findFirst({
        where: { status: "PENDING" },
        orderBy: { sendAt: "asc" },
        select: { sendAt: true },
    });
    sched.nextDue = next ? next.sendAt : null;
}

export function initScheduler() {
    // SCHEDULER_ENABLED=false: no scheduled-message job at all (zero DB polling)
    if (process.env.SCHEDULER_ENABLED === "false") {
        logger.info("Cron", "Scheduler disabled (SCHEDULER_ENABLED=false)");
        return;
    }
    // Run every minute
    cron.schedule("* * * * *", async () => {
        try {
            const now = new Date();
            if (smartPoll && sched.nextDue === undefined) await refreshNextDue();
            if (smartPoll && (sched.nextDue === null || (sched.nextDue && sched.nextDue > now))) return;
            
            // Fetch pending messages due for sending
            const pendingMessages = await prisma.scheduledMessage.findMany({
                where: {
                    status: "PENDING",
                    sendAt: {
                        lte: now
                    }
                },
                include: {
                    session: true
                }
            });

            if (pendingMessages.length === 0) { await refreshNextDue(); return; }

            // Only log if we're actually processing things to reduce noise
            logger.info("Cron", `Found ${pendingMessages.length} messages to send`);

            for (const msg of pendingMessages) {
                const instance = waManager.getInstance(msg.session.sessionId);

                if (!instance || !instance.socket) {
                    logger.warn("Cron", `Session ${msg.session.sessionId} not connected. Skipping.`);
                    // Optionally mark as FAILED or retry later
                    // keeping PENDING will define behavior (retry next minute)
                    // But if session is dead for long time, it piles up.
                    // Let's keep it PENDING for now.
                    continue;
                }

                try {
                    logger.info("Cron", `Sending to ${msg.jid}`);
                    
                    if (msg.mediaUrl) {
                        const type = msg.mediaType || "document";
                        let payload: any = {};
                        if (msg.content) payload.caption = msg.content;

                        const { safeFetchBuffer } = await import("@/lib/security");
                        const { buffer, fileName, contentType } = await safeFetchBuffer(msg.mediaUrl, {
                            maxBytes: 50 * 1024 * 1024,
                            timeoutMs: 15000
                        });

                        if (type === "video") {
                            payload.video = buffer;
                            payload.mimetype = contentType || "video/mp4";
                        } else if (type === "audio") {
                            payload.audio = buffer;
                            payload.mimetype = contentType || "audio/mp4";
                        } else if (type === "image") {
                            payload.image = buffer;
                            payload.mimetype = contentType || "image/jpeg";
                        } else {
                            payload.document = buffer;
                            payload.mimetype = contentType || "application/octet-stream";
                            payload.fileName = fileName || "document";
                        }
                        await instance.socket.sendMessage(msg.jid, payload);
                    } else {
                        await instance.socket.sendMessage(msg.jid, { text: msg.content || "" });
                    }

                    // Update status or compute next sendAt if recurring
                    if (msg.cronExpression) {
                        const interval = cronParser.parse(msg.cronExpression, { tz: "Asia/Jakarta" });
                        const nextDate = interval.next().toDate();
                        await prisma.scheduledMessage.update({
                            where: { id: msg.id },
                            data: { sendAt: nextDate } // Keep status as PENDING
                        });
                    } else {
                        await prisma.scheduledMessage.update({
                            where: { id: msg.id },
                            data: { status: "SENT" }
                        });
                    }

                } catch (error) {
                    logger.error("Cron", `Check failed for ${msg.id}`, error);
                    if (!msg.cronExpression) {
                        await prisma.scheduledMessage.update({
                            where: { id: msg.id },
                            data: { status: "FAILED" } // Failed to send
                        });
                    } else {
                        const interval = cronParser.parse(msg.cronExpression, { tz: "Asia/Jakarta" });
                        await prisma.scheduledMessage.update({
                            where: { id: msg.id },
                            data: { sendAt: interval.next().toDate() }
                        });
                    }
                }
            }

            await refreshNextDue();
        } catch (error) {
            sched.nextDue = undefined;
            logger.error("Cron", "Scheduler error:", error);
        }
    });
    
    logger.info("Cron", "Scheduler initialized");
}
