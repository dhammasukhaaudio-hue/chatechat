'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { BarChart3, MessageSquare, Clock, Users, CheckCircle2, RefreshCw, Bot } from 'lucide-react';
import { getApiBaseUrl } from '../lib/api-config';
import { authFetch } from '../lib/auth-fetch';

interface AnalyticsViewProps {
  organizationId: string;
  lang: 'my' | 'en';
}

interface AnalyticsData {
  organizationId: string;
  days: number;
  kpis: {
    totalConversations: number;
    activeConversations: number;
    unassignedConversations: number;
    resolvedConversations: number;
    resolutionRatePct: number;
    totalCustomers: number;
    totalMessages: number;
    inboundMessages: number;
    outboundAgentMessages: number;
    outboundBotMessages: number;
    internalNotes: number;
    avgFirstResponseSeconds: number;
  };
  dailyTrend: {
    date: string;
    label: string;
    inbound: number;
    outbound: number;
    bot: number;
    conversations: number;
  }[];
  channelBreakdown: {
    channelType: string;
    count: number;
    percentage: number;
  }[];
  agentPerformance: {
    agentId: string;
    name: string;
    role: string;
    status: string;
    assignedChats: number;
    resolvedChats: number;
    messagesSent: number;
  }[];
}

export const AnalyticsView: React.FC<AnalyticsViewProps> = ({ organizationId, lang }) => {
  const isMy = lang === 'my';
  const [days, setDays] = useState<7 | 30>(7);
  const [data, setData] = useState<AnalyticsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadAnalytics = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await authFetch(
        `${getApiBaseUrl()}/api/v1/chat/analytics?organizationId=${encodeURIComponent(organizationId)}&days=${days}`
      );
      const json = await res.json();
      if (!res.ok || !json?.success || !json?.data) {
        throw new Error(json?.error || 'Failed to load analytics');
      }
      setData(json.data);
    } catch (err: any) {
      setError(err?.message || 'Could not load analytics');
    } finally {
      setLoading(false);
    }
  }, [organizationId, days]);

  useEffect(() => {
    loadAnalytics();
  }, [loadAnalytics]);

  const formatResponseTime = (sec: number) => {
    if (!sec || sec <= 0) return '-';
    if (sec < 60) return `${sec}s`;
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    return `${mins}m ${rem}s`;
  };

  const maxDaily = data?.dailyTrend
    ? Math.max(1, ...data.dailyTrend.map((d) => d.inbound + d.outbound + d.bot))
    : 1;

  return (
    <div className="flex-1 bg-slate-50 overflow-y-auto p-4 sm:p-6 md:p-8">
      <div className="max-w-6xl mx-auto space-y-6">
        {/* Header */}
        <div className="bg-white rounded-2xl border border-slate-200 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-xs">
          <div>
            <h1 className="text-lg sm:text-xl font-bold text-slate-900 flex items-center gap-2">
              <BarChart3 size={20} className="text-blue-600" />
              <span>{isMy ? 'အရောင်းနှင့် ဝန်ဆောင်မှု အစီရင်ခံစာ (Analytics)' : 'Live Performance Analytics'}</span>
            </h1>
            <p className="text-xs text-slate-500 mt-1">
              {isMy
                ? 'နေ့စဉ် ဝင်စာ/ပြန်စာ အရေအတွက်၊ ပျမ်းမျှပြန်ဖြေချိန်နှင့် ချန်နယ်အလိုက် စာရင်းချုပ်'
                : 'Real-time KPIs, daily messaging volume, channel breakdown & team performance'}
            </p>
          </div>

          <div className="flex items-center gap-2">
            <div className="flex bg-slate-100 p-1 rounded-xl text-xs font-semibold">
              <button
                type="button"
                onClick={() => setDays(7)}
                className={`px-3 py-1.5 rounded-lg transition ${
                  days === 7 ? 'bg-white text-blue-600 shadow-xs' : 'text-slate-600'
                }`}
              >
                {isMy ? '၇ ရက်' : '7 Days'}
              </button>
              <button
                type="button"
                onClick={() => setDays(30)}
                className={`px-3 py-1.5 rounded-lg transition ${
                  days === 30 ? 'bg-white text-blue-600 shadow-xs' : 'text-slate-600'
                }`}
              >
                {isMy ? '၃၀ ရက်' : '30 Days'}
              </button>
            </div>
            <button
              type="button"
              onClick={loadAnalytics}
              disabled={loading}
              className="p-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-600"
              title="Refresh"
            >
              <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>

        {error && (
          <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-medium">
            {error}
          </div>
        )}

        {/* KPI Cards */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-xs">
            <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-2">
              <span>{isMy ? 'စုစုပေါင်း စကားဝိုင်း' : 'Total Conversations'}</span>
              <MessageSquare size={16} className="text-blue-600" />
            </div>
            <p className="text-2xl font-extrabold text-slate-900">{data?.kpis.totalConversations ?? 0}</p>
            <p className="text-[11px] text-emerald-600 font-semibold mt-1">
              {isMy ? `ပြီးစီးမှု: ${data?.kpis.resolutionRatePct ?? 0}%` : `Resolution: ${data?.kpis.resolutionRatePct ?? 0}%`}
            </p>
          </div>

          <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-xs">
            <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-2">
              <span>{isMy ? 'ပျမ်းမျှ ပြန်ဖြေချိန်' : 'Avg First Response'}</span>
              <Clock size={16} className="text-amber-500" />
            </div>
            <p className="text-2xl font-extrabold text-slate-900">
              {formatResponseTime(data?.kpis.avgFirstResponseSeconds ?? 0)}
            </p>
            <p className="text-[11px] text-slate-500 mt-1">
              {isMy ? `မခွဲရသေး: ${data?.kpis.unassignedConversations ?? 0}` : `Unassigned: ${data?.kpis.unassignedConversations ?? 0}`}
            </p>
          </div>

          <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-xs">
            <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-2">
              <span>{isMy ? 'မက်ဆေ့ခ်ျ စုစုပေါင်း' : 'Total Messages'}</span>
              <Bot size={16} className="text-indigo-600" />
            </div>
            <p className="text-2xl font-extrabold text-slate-900">{data?.kpis.totalMessages ?? 0}</p>
            <p className="text-[11px] text-slate-500 mt-1">
              {isMy
                ? `ဝယ်သူ: ${data?.kpis.inboundMessages ?? 0} • AI: ${data?.kpis.outboundBotMessages ?? 0}`
                : `In: ${data?.kpis.inboundMessages ?? 0} • AI: ${data?.kpis.outboundBotMessages ?? 0}`}
            </p>
          </div>

          <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-xs">
            <div className="flex items-center justify-between text-slate-500 text-xs font-medium mb-2">
              <span>{isMy ? 'CRM ဝယ်သူ စုစုပေါင်း' : 'Total Customers'}</span>
              <Users size={16} className="text-emerald-600" />
            </div>
            <p className="text-2xl font-extrabold text-slate-900">{data?.kpis.totalCustomers ?? 0}</p>
            <p className="text-[11px] text-slate-500 mt-1">
              {isMy
                ? `ပြီးစီးပြီး Chat: ${data?.kpis.resolvedConversations ?? 0}`
                : `Resolved: ${data?.kpis.resolvedConversations ?? 0}`}
            </p>
          </div>
        </div>

        {/* Daily Volume + Channel Breakdown */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          <div className="lg:col-span-2 bg-white rounded-2xl border border-slate-200 p-5 shadow-xs">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-sm font-bold text-slate-900">
                {isMy ? `နေ့စဉ် မက်ဆေ့ခ်ျ အခြေအနေ (${days} ရက်)` : `Daily Message Volume (${days} Days)`}
              </h2>
              <div className="flex items-center gap-3 text-[11px] font-medium text-slate-500">
                <span className="flex items-center gap-1">
                  <span className="w-2.5 h-2.5 rounded-xs bg-blue-500 inline-block" /> {isMy ? 'ဝင်စာ' : 'Inbound'}
                </span>
                <span className="flex items-center gap-1">
                  <span className="w-2.5 h-2.5 rounded-xs bg-emerald-500 inline-block" /> {isMy ? 'ပြန်စာ' : 'Agent/AI'}
                </span>
              </div>
            </div>

            <div className="h-48 flex items-end gap-1.5 sm:gap-2 pt-4 overflow-x-auto">
              {(data?.dailyTrend || []).slice(-14).map((day) => {
                const inH = Math.round((day.inbound / maxDaily) * 100);
                const outTotal = day.outbound + day.bot;
                const outH = Math.round((outTotal / maxDaily) * 100);
                return (
                  <div key={day.date} className="flex-1 min-w-[26px] flex flex-col items-center gap-1 h-full justify-end">
                    <div className="w-full flex items-end justify-center gap-0.5 h-36">
                      <div
                        title={`${day.label} Inbound: ${day.inbound}`}
                        style={{ height: `${Math.max(day.inbound > 0 ? 6 : 2, inH)}%` }}
                        className="w-2.5 sm:w-3 bg-blue-500 rounded-t transition-all"
                      />
                      <div
                        title={`${day.label} Outbound: ${outTotal}`}
                        style={{ height: `${Math.max(outTotal > 0 ? 6 : 2, outH)}%` }}
                        className="w-2.5 sm:w-3 bg-emerald-500 rounded-t transition-all"
                      />
                    </div>
                    <span className="text-[10px] text-slate-400 font-mono">{day.label}</span>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-xs space-y-3.5">
            <h2 className="text-sm font-bold text-slate-900">
              {isMy ? 'ချန်နယ်အလိုက် စကားဝိုင်းများ' : 'Channel Breakdown'}
            </h2>
            {(data?.channelBreakdown || []).map((ch) => (
              <div key={ch.channelType} className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-700">{ch.channelType}</span>
                  <span className="text-slate-500 font-mono">
                    {ch.count} ({ch.percentage}%)
                  </span>
                </div>
                <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                  <div
                    style={{ width: `${ch.percentage}%` }}
                    className="h-full bg-blue-600 rounded-full transition-all"
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Agent Performance Table */}
        <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-xs">
          <h2 className="text-sm font-bold text-slate-900 mb-3 flex items-center gap-2">
            <CheckCircle2 size={16} className="text-emerald-600" />
            <span>{isMy ? 'အဖွဲ့ဝင်များ၏ စွမ်းဆောင်ရည်' : 'Team Performance'}</span>
          </h2>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="py-2.5 px-3">{isMy ? 'အဖွဲ့ဝင်' : 'Member'}</th>
                  <th className="py-2.5 px-3">{isMy ? 'ရာထူး' : 'Role'}</th>
                  <th className="py-2.5 px-3 text-center">{isMy ? 'လက်ခံ Chat' : 'Assigned'}</th>
                  <th className="py-2.5 px-3 text-center">{isMy ? 'ပြီးစီး Chat' : 'Resolved'}</th>
                  <th className="py-2.5 px-3 text-center">{isMy ? 'ပို့ပြီးစာ' : 'Messages Sent'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(data?.agentPerformance || []).map((ag) => (
                  <tr key={ag.agentId} className="hover:bg-slate-50">
                    <td className="py-2.5 px-3 font-semibold text-slate-800">{ag.name}</td>
                    <td className="py-2.5 px-3 text-slate-500">{ag.role}</td>
                    <td className="py-2.5 px-3 text-center font-mono">{ag.assignedChats}</td>
                    <td className="py-2.5 px-3 text-center font-mono text-emerald-700 font-bold">{ag.resolvedChats}</td>
                    <td className="py-2.5 px-3 text-center font-mono text-blue-700 font-bold">{ag.messagesSent}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
};
