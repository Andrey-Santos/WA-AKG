import { prisma } from "@/lib/prisma";
import { NextResponse, NextRequest } from "next/server";
import { getAuthenticatedUser, canAccessSession } from "@/lib/api-auth";
import { isBroadcastRunning, stopBroadcast } from "@/modules/whatsapp/broadcast-runner";

// POST /api/messages/[sessionId]/broadcast/history/[logId]/stop
// The send in progress finishes, nothing else goes out. Resume later with .../resume (already-sent contacts are skipped).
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

        if (!isBroadcastRunning(logId)) {
            return NextResponse.json({ status: false, message: `Broadcast is not running (status: ${log.status})` }, { status: 409 });
        }

        stopBroadcast(logId);
        return NextResponse.json({ status: true, message: "Stopping broadcast" });
    } catch (e) {
        console.error("Broadcast stop error:", e);
        return NextResponse.json({ status: false, message: "Failed to stop broadcast" }, { status: 500 });
    }
}
