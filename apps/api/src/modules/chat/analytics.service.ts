import { prisma } from '@chatechat/database';
import { RoutingService } from './routing.service';

export class AnalyticsService {
  public static async getOrganizationAnalytics(orgId: string, rawDays = 7) {
    const days = Math.max(1, Math.min(90, Number(rawDays) || 7));
    const now = new Date();
    const startDate = new Date(now);
    startDate.setHours(0, 0, 0, 0);
    startDate.setDate(startDate.getDate() - (days - 1));

    const [conversations, messagesInRange, totalCustomers, members] = await Promise.all([
      prisma.conversation
        .findMany({
          where: { organizationId: orgId },
          select: {
            id: true,
            status: true,
            channelType: true,
            assignedAgentId: true,
            createdAt: true,
            lastMessageAt: true,
            closedAt: true,
          },
        })
        .catch(() => []),
      prisma.message
        .findMany({
          where: {
            createdAt: { gte: startDate },
            conversation: { organizationId: orgId },
          },
          select: {
            id: true,
            conversationId: true,
            senderType: true,
            senderId: true,
            senderName: true,
            isInternal: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'asc' },
        })
        .catch(() => []),
      prisma.customer.count({ where: { organizationId: orgId } }).catch(() => 0),
      RoutingService.getOrgMembers(orgId),
    ]);

    const totalConversations = conversations.length;
    const resolvedConversations = conversations.filter(
      (c: any) => c.status === 'RESOLVED' || c.status === 'CLOSED'
    ).length;
    const unassignedConversations = conversations.filter((c: any) => c.status === 'UNASSIGNED').length;
    const activeConversations = totalConversations - resolvedConversations;
    const resolutionRatePct =
      totalConversations > 0 ? Math.round((resolvedConversations / totalConversations) * 100) : 0;

    let inboundMessages = 0;
    let outboundAgentMessages = 0;
    let outboundBotMessages = 0;
    let internalNotes = 0;

    // Group messages per day & compute first response time
    const dayMap = new Map<
      string,
      { date: string; label: string; inbound: number; outbound: number; bot: number; conversations: Set<string> }
    >();

    for (let i = 0; i < days; i++) {
      const d = new Date(startDate);
      d.setDate(startDate.getDate() + i);
      const isoDate = d.toISOString().slice(0, 10);
      const label = `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
      dayMap.set(isoDate, { date: isoDate, label, inbound: 0, outbound: 0, bot: 0, conversations: new Set() });
    }

    const firstCustomerByConv = new Map<string, number>();
    const firstReplyDiffsSec: number[] = [];
    const repliedConvSet = new Set<string>();
    const msgCountByAgentId = new Map<string, number>();

    for (const m of messagesInRange as any[]) {
      if (m.isInternal) {
        internalNotes++;
        continue;
      }

      const dayKey = new Date(m.createdAt).toISOString().slice(0, 10);
      const bucket = dayMap.get(dayKey);
      if (bucket && m.conversationId) {
        bucket.conversations.add(m.conversationId);
      }

      const ts = new Date(m.createdAt).getTime();

      if (m.senderType === 'CUSTOMER') {
        inboundMessages++;
        if (bucket) bucket.inbound++;
        if (!firstCustomerByConv.has(m.conversationId)) {
          firstCustomerByConv.set(m.conversationId, ts);
        }
      } else if (m.senderType === 'AGENT' || m.senderType === 'BOT') {
        if (m.senderType === 'AGENT') {
          outboundAgentMessages++;
          if (bucket) bucket.outbound++;
          if (m.senderId) {
            msgCountByAgentId.set(m.senderId, (msgCountByAgentId.get(m.senderId) || 0) + 1);
          }
        } else {
          outboundBotMessages++;
          if (bucket) bucket.bot++;
        }

        const firstCustTs = firstCustomerByConv.get(m.conversationId);
        if (firstCustTs && !repliedConvSet.has(m.conversationId) && ts >= firstCustTs) {
          repliedConvSet.add(m.conversationId);
          firstReplyDiffsSec.push(Math.round((ts - firstCustTs) / 1000));
        }
      }
    }

    const avgFirstResponseSeconds =
      firstReplyDiffsSec.length > 0
        ? Math.round(firstReplyDiffsSec.reduce((a, b) => a + b, 0) / firstReplyDiffsSec.length)
        : 0;

    const dailyTrend = Array.from(dayMap.values()).map((d) => ({
      date: d.date,
      label: d.label,
      inbound: d.inbound,
      outbound: d.outbound,
      bot: d.bot,
      conversations: d.conversations.size,
    }));

    const channelCounts: Record<string, number> = {
      TELEGRAM: 0,
      MESSENGER: 0,
      VIBER: 0,
      TIKTOK: 0,
      WEB_WIDGET: 0,
    };

    for (const c of conversations as any[]) {
      const ch = c.channelType || 'TELEGRAM';
      channelCounts[ch] = (channelCounts[ch] || 0) + 1;
    }

    const channelBreakdown = Object.entries(channelCounts).map(([channelType, count]) => ({
      channelType,
      count,
      percentage: totalConversations > 0 ? Math.round((count / totalConversations) * 100) : 0,
    }));

    const agentPerformance = members.map((member) => {
      const assigned = (conversations as any[]).filter((c) => c.assignedAgentId === member.id);
      const resolved = assigned.filter((c) => c.status === 'RESOLVED' || c.status === 'CLOSED');
      return {
        agentId: member.id,
        name: member.name,
        role: member.role,
        status: member.status,
        assignedChats: assigned.length,
        resolvedChats: resolved.length,
        messagesSent: msgCountByAgentId.get(member.id) || 0,
      };
    });

    return {
      organizationId: orgId,
      days,
      kpis: {
        totalConversations,
        activeConversations,
        unassignedConversations,
        resolvedConversations,
        resolutionRatePct,
        totalCustomers,
        totalMessages: inboundMessages + outboundAgentMessages + outboundBotMessages,
        inboundMessages,
        outboundAgentMessages,
        outboundBotMessages,
        internalNotes,
        avgFirstResponseSeconds,
      },
      dailyTrend,
      channelBreakdown,
      agentPerformance,
    };
  }
}
