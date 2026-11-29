import { prisma } from '@chatechat/database';
import { SOCKET_EVENTS } from '@chatechat/shared-types';
import { userStore } from '../auth/user-store.service';
import { PersistentStore } from '../common/persistent-store.service';

export const MIN_SEATS_FOR_AUTO_ASSIGN = 5;

export type RoutingStrategy = 'ROUND_ROBIN' | 'LEAST_BUSY';

export interface OrgRoutingConfig {
  enabled: boolean;
  strategy: RoutingStrategy;
  onlyOnlineAgents: boolean;
  maxConcurrentChats: number;
  lastAssignedIndex: number;
}

const DEFAULT_CONFIG: OrgRoutingConfig = {
  enabled: false,
  strategy: 'ROUND_ROBIN',
  onlyOnlineAgents: false,
  maxConcurrentChats: 10,
  lastAssignedIndex: -1,
};

export interface OrgMemberSummary {
  id: string;
  name: string;
  email: string;
  role: string;
  status: string;
}

export class RoutingService {
  private static configKey(orgId: string): string {
    return `routing_config_${orgId.toLowerCase().trim()}`;
  }

  public static async getOrgMembers(orgId: string): Promise<OrgMemberSummary[]> {
    const cleanOrg = orgId.toLowerCase().trim();
    await userStore.ready;

    const byKey = new Map<string, OrgMemberSummary>();

    const storeUsers = userStore.getAll().filter((u) => {
      const uOrg = (u.organizationId || '').toLowerCase().trim();
      return uOrg === cleanOrg;
    });

    for (const u of storeUsers) {
      const k = (u.email || u.id).toLowerCase();
      byKey.set(k, {
        id: u.id,
        name: u.name,
        email: u.email,
        role: (u.role || 'AGENT').toUpperCase(),
        status: (u.status || 'ONLINE').toUpperCase(),
      });
    }

    try {
      const dbUsers = await prisma.user.findMany({
        where: { organizationId: orgId },
        select: { id: true, name: true, email: true, role: true, status: true },
      });
      for (const u of dbUsers) {
        const k = (u.email || u.id).toLowerCase();
        if (!byKey.has(k)) {
          byKey.set(k, {
            id: u.id,
            name: u.name,
            email: u.email,
            role: (u.role || 'AGENT').toUpperCase(),
            status: (u.status || 'OFFLINE').toUpperCase(),
          });
        }
      }
    } catch {}

    return Array.from(byKey.values());
  }

  public static async getRoutingStatus(orgId: string) {
    const members = await this.getOrgMembers(orgId);
    const saved = await PersistentStore.get<Partial<OrgRoutingConfig>>(this.configKey(orgId));
    const eligible = members.length >= MIN_SEATS_FOR_AUTO_ASSIGN;

    const config: OrgRoutingConfig = {
      ...DEFAULT_CONFIG,
      ...(saved || {}),
      // Strict enforcement: force disabled if organization has < 5 total members
      enabled: eligible ? Boolean(saved?.enabled) : false,
    };

    return {
      organizationId: orgId,
      memberCount: members.length,
      minSeatsRequired: MIN_SEATS_FOR_AUTO_ASSIGN,
      eligible,
      config,
      members,
    };
  }

  public static async updateRoutingConfig(
    orgId: string,
    patch: Partial<OrgRoutingConfig>
  ) {
    const status = await this.getRoutingStatus(orgId);
    if (patch.enabled === true && !status.eligible) {
      const err: any = new Error(
        `Auto-Assignment စနစ်ကို Owner အကောင့်အပါအဝင် အဖွဲ့ဝင် ${MIN_SEATS_FOR_AUTO_ASSIGN} ဦးနှင့်အထက် ဝယ်ယူထားသော ဆိုင်များအတွက်သာ အသုံးပြုနိုင်ပါသည်`
      );
      err.code = 'SEAT_LIMIT_REQUIRED';
      throw err;
    }

    const next: OrgRoutingConfig = {
      enabled: status.eligible ? (patch.enabled ?? status.config.enabled) : false,
      strategy: patch.strategy === 'LEAST_BUSY' ? 'LEAST_BUSY' : patch.strategy === 'ROUND_ROBIN' ? 'ROUND_ROBIN' : status.config.strategy,
      onlyOnlineAgents:
        typeof patch.onlyOnlineAgents === 'boolean'
          ? patch.onlyOnlineAgents
          : status.config.onlyOnlineAgents,
      maxConcurrentChats:
        typeof patch.maxConcurrentChats === 'number' && patch.maxConcurrentChats >= 1 && patch.maxConcurrentChats <= 100
          ? Math.floor(patch.maxConcurrentChats)
          : status.config.maxConcurrentChats,
      lastAssignedIndex: status.config.lastAssignedIndex,
    };

    await PersistentStore.set(this.configKey(orgId), next);
    return {
      ...status,
      config: next,
    };
  }

  public static async autoAssignIfEligible(
    orgId: string,
    conversationId: string,
    onlineAgentIds?: Set<string>,
    io?: any
  ): Promise<{ agentId: string; agentName: string } | null> {
    try {
      const status = await this.getRoutingStatus(orgId);
      if (!status.eligible || !status.config.enabled || status.members.length === 0) {
        return null;
      }

      const conv = await prisma.conversation
        .findUnique({
          where: { id: conversationId },
          select: { id: true, assignedAgentId: true, status: true },
        })
        .catch(() => null);

      if (!conv || conv.assignedAgentId || conv.status === 'RESOLVED' || conv.status === 'CLOSED') {
        return null;
      }

      let pool = status.members;
      if (status.config.onlyOnlineAgents && onlineAgentIds && onlineAgentIds.size > 0) {
        const onlinePool = pool.filter((m) => onlineAgentIds.has(m.id));
        if (onlinePool.length > 0) {
          pool = onlinePool;
        }
      }

      const loadGroups = await prisma.conversation
        .groupBy({
          by: ['assignedAgentId'],
          where: {
            organizationId: orgId,
            status: { in: ['ACTIVE', 'WAITING'] },
            assignedAgentId: { not: null },
          },
          _count: true,
        })
        .catch(() => []);

      const loadMap = new Map<string, number>();
      for (const row of loadGroups as any[]) {
        if (row.assignedAgentId) {
          loadMap.set(row.assignedAgentId, Number(row._count || 0));
        }
      }

      const underCap = pool.filter((m) => (loadMap.get(m.id) || 0) < status.config.maxConcurrentChats);
      const candidates = underCap.length > 0 ? underCap : pool;

      let chosen: OrgMemberSummary;
      let nextIdx = status.config.lastAssignedIndex;

      if (status.config.strategy === 'LEAST_BUSY') {
        chosen = [...candidates].sort((a, b) => (loadMap.get(a.id) || 0) - (loadMap.get(b.id) || 0))[0];
      } else {
        nextIdx = (status.config.lastAssignedIndex + 1) % candidates.length;
        chosen = candidates[nextIdx];
        await PersistentStore.set(this.configKey(orgId), {
          ...status.config,
          lastAssignedIndex: nextIdx,
        }).catch(() => {});
      }

      // Ensure chosen user exists in Prisma users table so FK never fails
      const dbUser = await prisma.user.findUnique({ where: { id: chosen.id }, select: { id: true } }).catch(() => null);
      if (!dbUser) {
        return null;
      }

      await prisma.conversation.update({
        where: { id: conversationId },
        data: {
          assignedAgentId: chosen.id,
          status: 'ACTIVE',
          handoverStatus: 'TRANSFERRED_TO_AGENT',
        },
      });

      if (io) {
        io.to(`org:${orgId.toLowerCase().trim()}`).emit(SOCKET_EVENTS.CONVERSATION_ASSIGNED, {
          conversationId,
          assignedAgent: { id: chosen.id, name: chosen.name },
          autoAssigned: true,
        });
      }

      return { agentId: chosen.id, agentName: chosen.name };
    } catch {
      return null;
    }
  }
}
