import { NextResponse, NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { waManager } from "@/modules/whatsapp/manager";
import { getAuthenticatedUser, canAccessSession } from "@/lib/api-auth";
import { sanitizePhoneToJid } from "@/lib/jid-utils";
import { startBroadcast } from "@/modules/whatsapp/broadcast-runner";
import { z } from "zod";

export const normalizeBroadcastJid = sanitizePhoneToJid;

const escapeRegex = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Applies removeFromName / firstNameOnly to a contact name used for @Nome. */
function cleanRecipientName(name: string, removeFromName: string[] = [], firstNameOnly = false): string {
    let out = name;
    if (removeFromName.length) {
        const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${removeFromName.map(escapeRegex).join("|")})(?![\\p{L}\\p{N}])`, "giu");
        out = out.replace(re, " ");
    }
    out = out.replace(/\s{2,}/g, " ").trim();
    return firstNameOnly ? out.split(" ")[0] ?? "" : out;
}

const broadcastBodySchema = z.object({
    recipients: z.array(z.string()),
    // Optional name per recipient (keyed by the same value sent in `recipients`), used for the @Nome placeholder
    recipientNames: z.record(z.string(), z.string()).optional(),
    message: z.string().min(1),
    // Words removed from every name before @Nome is replaced (case-insensitive, whole words), e.g. ["Comprador"]
    removeFromName: z.array(z.string().min(1)).max(50).optional(),
    // @Nome becomes only the first word of the name
    firstNameOnly: z.boolean().default(false),
    delay: z.number().optional(),
    antiBan: z.boolean().default(true)
});

export async function POST(
    request: NextRequest,
    { params }: { params: Promise<{ sessionId: string }> }
) {
    try {
        const user = await getAuthenticatedUser(request);
        if (!user) {
            return NextResponse.json({ status: false, message: "Unauthorized", error: "Unauthorized" }, { status: 401 });
        }

        const { sessionId } = await params;
        const body = await request.json();

        const parseResult = broadcastBodySchema.safeParse(body);
        if (!parseResult.success) {
            return NextResponse.json({ error: parseResult.error.flatten() }, { status: 400 });
        }

        const { recipients, message, delay, antiBan, recipientNames, removeFromName, firstNameOnly } = parseResult.data;
        const nameByJid = new Map<string, string>();
        for (const [raw, name] of Object.entries(recipientNames ?? {})) {
            const jid = normalizeBroadcastJid(raw);
            if (jid) nameByJid.set(jid, cleanRecipientName(name, removeFromName, firstNameOnly));
        }

        // Sanitize & normalize recipients (strip '+', whitespace, non-digits, ensure valid WhatsApp JID format)
        const normalizedRecipients = Array.from(
            new Set(recipients.map(normalizeBroadcastJid).filter((j): j is string => Boolean(j)))
        );

        if (normalizedRecipients.length === 0) {
            return NextResponse.json(
                { status: false, message: "No valid recipient JIDs provided", error: "No valid recipient JIDs" },
                { status: 400 }
            );
        }

        const canAccess = await canAccessSession(user.id, user.role, sessionId);
        if (!canAccess) {
            return NextResponse.json({ status: false, message: "Forbidden", error: "Forbidden" }, { status: 403 });
        }

        const instance = waManager.getInstance(sessionId);
        if (!instance?.socket) {
            return NextResponse.json({ status: false, message: "Session not ready", error: "Session not ready" }, { status: 503 });
        }

        // --- Save BroadcastLog & recipients (with their cleaned @Nome name) so it can be stopped and resumed ---
        const log = await prisma.broadcastLog.create({
            data: {
                sessionId,
                message,
                total: normalizedRecipients.length,
                delay: delay || 0, // 0 = default random 10-30s
                antiBan,
                status: "running",
                recipients: {
                    create: normalizedRecipients.map(jid => ({
                        jid,
                        name: nameByJid.get(jid) ?? null,
                        status: "pending"
                    }))
                }
            }
        });

        startBroadcast(log.id);

        return NextResponse.json({
            status: true,
            message: "Broadcast started",
            data: { broadcastId: log.id, total: normalizedRecipients.length }
        });

    } catch (e) {
        console.error("Broadcast error", e);
        return NextResponse.json({ status: false, message: "Failed to start broadcast", error: "Failed to start broadcast" }, { status: 500 });
    }
}
