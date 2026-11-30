import { prisma } from "@/lib/prisma";
import { NextResponse, NextRequest } from "next/server";
import { getAuthenticatedUser, canAccessSession } from "@/lib/api-auth";
import { waManager } from "@/modules/whatsapp/manager";
import { isBroadcastRunning, startBroadcast } from "@/modules/whatsapp/broadcast-runner";

// POST /api/messages/[sessionId]/broadcast/history/[logId]/resume
// Continues a stopped (or interrupted) broadcast with the same text, only to contacts still pending.
export async function POST(
    request: NextRequest,
    { params }: { params: Promise<{ sessionId: string; logId: string }> }
) {
    try {
        const user = await getAuthenticatedUser(request);
        if (!user) return NextResponse.json({ status: false, message: "Unauthorized" }, { status: 401 });

        const { sessionId, logId } = await params;
        if (!(await canAccessSession(user.id, user.role, sessionId))) {
            return NextResponse.json({ status: false, message: "Forbidden" }, { status: 403 });
        }

        const log = await prisma.broadcastLog.findFirst({ where: { id: logId, sessionId }, select: { status: true } });
        if (!log) return NextResponse.json({ status: false, message: "Broadcast not found" }, { status: 404 });

        if (isBroadcastRunning(logId) || log.status === "running") {
            return NextResponse.json({ status: false, message: "Broadcast is already running" }, { status: 409 });
        }

        const remaining = await prisma.broadcastRecipient.count({ where: { broadcastLogId: logId, status: "pending" } });
        if (remaining === 0) {
            return NextResponse.json({ status: false, message: "No pending recipients to resume" }, { status: 409 });
        }

        if (!waManager.getInstance(sessionId)?.socket) {
            return NextResponse.json({ status: false, message: "Session not ready" }, { status: 503 });
        }

        await prisma.broadcastLog.update({ where: { id: logId }, data: { status: "running", completedAt: null } });
        startBroadcast(logId);

        return NextResponse.json({ status: true, message: "Broadcast resumed", data: { broadcastId: logId, remaining } });
    } catch (e) {
        console.error("Broadcast resume error:", e);
        return NextResponse.json({ status: false, message: "Failed to resume broadcast" }, { status: 500 });
    }
}
