'use client';

import React, { useState, useEffect, useRef } from 'react';
import { Sidebar } from '../components/Sidebar';
import { ConversationList } from '../components/ConversationList';
import { ChatArea } from '../components/ChatArea';
import { CustomerProfile } from '../components/CustomerProfile';
import { CustomersView } from '../components/CustomersView';
import { ChannelsView, getInitialChannels } from '../components/ChannelsView';
import { AiBotView } from '../components/AiBotView';
import { AnalyticsView } from '../components/AnalyticsView';
import { SettingsView } from '../components/SettingsView';
import { LoginView } from '../components/LoginView';
import { ProfileModal } from '../components/ProfileModal';
import { ChateChatLogo } from '../components/ChateChatLogo';
import { useSocket } from '../hooks/useSocket';
import { Conversation, Message, CannedResponse, ChannelQuotaDetails, ChannelType, ConversationStatus, HandoverStatus, Customer } from '../types';
import { Language } from '../lib/translations';
import { getApiBaseUrl } from '../lib/api-config';
import { authFetch, clearAuthToken, getAuthToken, isJwtFormat } from '../lib/auth-fetch';
import {
  Menu,
  Zap,
  Globe,
  MessageSquare,
  Users,
  Layers,
  Bot,
  Settings as SettingsIcon,
  Download,
  ShieldCheck,
  X,
} from 'lucide-react';

// Initial Mock Conversations
const INITIAL_CONVERSATIONS: Conversation[] = [
  {
    id: 'conv_1',
    organizationId: 'org_royal',
    customerId: 'cust_1',
    channelConnectionId: 'chan_fb',
    status: 'ACTIVE',
    handoverStatus: 'TRANSFERRED_TO_AGENT',
    channelType: 'MESSENGER',
    externalThreadId: 'psid_987654321',
    unreadCount: 0,
    lastMessageSnippet: 'မင်္ဂလာပါရှင် အကျီ size M ရသေးလားရှင့်?',
    lastMessageAt: new Date(Date.now() - 5 * 60000).toISOString(),
    customer: {
      id: 'cust_1',
      name: 'မေသူခိုင်',
      phone: '09798765432',
      address: 'အမှတ် ၄၅၊ သရက်တော ၃ လမ်း၊ စမ်းချောင်းမြို့နယ်',
      city: 'ရန်ကုန်',
      tags: ['VIP', 'KPay Regular'],
      totalOrders: 3,
      totalSpentMmk: 85000,
      identities: [
        { id: 'id_1', channelType: 'MESSENGER', externalId: 'psid_987654321', externalUsername: 'May Thu Khine' },
        { id: 'id_2', channelType: 'VIBER', externalId: '09798765432', externalUsername: 'May Thu' },
      ],
    },
    assignedAgent: { id: 'agent_1', name: 'မသူဇာ' },
  },
  {
    id: 'conv_2',
    organizationId: 'org_royal',
    customerId: 'cust_2',
    channelConnectionId: 'chan_tg',
    status: 'UNASSIGNED',
    handoverStatus: 'BOT_HANDLING',
    channelType: 'TELEGRAM',
    externalThreadId: 'tg_chat_112233',
    unreadCount: 1,
    lastMessageSnippet: 'KPay နဲ့ လွှဲလို့ရလားခင်ဗျ?',
    lastMessageAt: new Date(Date.now() - 15 * 60000).toISOString(),
    customer: {
      id: 'cust_2',
      name: 'ကိုအောင်ကို',
      phone: '09450011223',
      address: '၇၃ လမ်း၊ ၂၈x၂၉ ကြား',
      city: 'မန္တလေး',
      tags: ['New Customer'],
      totalOrders: 1,
      totalSpentMmk: 25000,
      identities: [
        { id: 'id_3', channelType: 'TELEGRAM', externalId: 'tg_chat_112233', externalUsername: '@AungKo_MDY' },
      ],
    },
  },
  {
    id: 'conv_3',
    organizationId: 'org_royal',
    customerId: 'cust_3',
    channelConnectionId: 'chan_viber',
    status: 'ACTIVE',
    handoverStatus: 'TRANSFERRED_TO_AGENT',
    channelType: 'VIBER',
    externalThreadId: 'viber_uid_9988',
    unreadCount: 0,
    lastMessageSnippet: 'ငွေလွှဲပြေစာ ပို့ပေးထားပါတယ်ရှင်',
    lastMessageAt: new Date(Date.now() - 45 * 60000).toISOString(),
    customer: {
      id: 'cust_3',
      name: 'ဒေါ်လှလှဝင်း',
      phone: '09250123456',
      address: 'ဗဟန်းမြို့နယ်၊ ရွှေတောင်ကြား',
      city: 'ရန်ကုန်',
      tags: ['Wholesale'],
      totalOrders: 8,
      totalSpentMmk: 450000,
      identities: [
        { id: 'id_4', channelType: 'VIBER', externalId: 'viber_uid_9988', externalUsername: 'Daw Hla Hla Win' },
      ],
    },
    assignedAgent: { id: 'agent_1', name: 'မသူဇာ' },
  },
  {
    id: 'conv_4',
    organizationId: 'org_royal',
    customerId: 'cust_4',
    channelConnectionId: 'chan_tiktok',
    status: 'UNASSIGNED',
    handoverStatus: 'HUMAN_REQUESTED',
    channelType: 'TIKTOK',
    externalThreadId: 'tt_user_5566',
    unreadCount: 1,
    lastMessageSnippet: 'လူနဲ့ပြောချင်တယ်ဗျ.. အော်ဒါအရေးကြီးတင်ချင်လို့ admin ခေါ်ပေးပါ',
    lastMessageAt: new Date(Date.now() - 120 * 60000).toISOString(),
    customer: {
      id: 'cust_4',
      name: 'TikTok User 99',
      phone: '09887766554',
      address: 'မင်္ဂလာတောင်ညွန့်၊ ရန်ကုန်',
      city: 'ရန်ကုန်',
      tags: ['Live Buyer'],
      totalOrders: 0,
      totalSpentMmk: 0,
      identities: [
        { id: 'id_5', channelType: 'TIKTOK', externalId: 'tt_user_5566', externalUsername: '@mg_mg_style' },
      ],
    },
  },
];

// Initial Messages
const INITIAL_MESSAGES: Record<string, Message[]> = {
  conv_1: [
    {
      id: 'm1',
      conversationId: 'conv_1',
      senderType: 'CUSTOMER',
      senderName: 'မေသူခိုင်',
      type: 'TEXT',
      content: 'မင်္ဂလာပါရှင် အကျီ size M ရသေးလားရှင့်?',
      isInternal: false,
      createdAt: new Date(Date.now() - 5 * 60000).toISOString(),
    },
    {
      id: 'm2',
      conversationId: 'conv_1',
      senderType: 'AGENT',
      senderName: 'မသူဇာ',
      type: 'TEXT',
      content: 'ဟုတ်ကဲ့ မင်္ဂလာပါ မမေသူခိုင်ရှင်။ အကျီ size M အနက်ရောင်ရော၊ အဖြူရောင်ပါ stock အသင့်ရှိပါသေးတယ်ရှင်။',
      isInternal: false,
      createdAt: new Date(Date.now() - 4 * 60000).toISOString(),
    },
    {
      id: 'm3',
      conversationId: 'conv_1',
      senderType: 'AGENT',
      senderName: 'မသူဇာ',
      type: 'NOTE',
      content: 'ဒီ customer က ပုံမှန်ဆို အနက်ရောင်ပဲ ဝယ်လေ့ရှိတယ်။ size L လဲ အဆင်ပြေတယ်ပြောဖူးတယ်။',
      isInternal: true,
      createdAt: new Date(Date.now() - 3 * 60000).toISOString(),
    },
  ],
  conv_2: [
    {
      id: 'm4',
      conversationId: 'conv_2',
      senderType: 'CUSTOMER',
      senderName: 'ကိုအောင်ကို',
      type: 'TEXT',
      content: 'KPay နဲ့ လွှဲလို့ရလားခင်ဗျ?',
      isInternal: false,
      createdAt: new Date(Date.now() - 15 * 60000).toISOString(),
    },
    {
      id: 'm5',
      conversationId: 'conv_2',
      senderType: 'BOT',
      senderName: 'ChateChat AI Bot',
      type: 'TEXT',
      content: 'ဟုတ်ကဲ့ ရပါတယ်ခင်ဗျာ။ KBZPay အကောင့် 09987654321 (ဒေါ်စုစုဝင်း) သို့ လွှဲပေးပို့နိုင်ပါသည်။ လွှဲပြီးပါက ပြေစာ screenshot လေး ပို့ပေးပါခင်ဗျာ။',
      isInternal: false,
      createdAt: new Date(Date.now() - 14 * 60000).toISOString(),
    },
  ],
  conv_3: [
    {
      id: 'm6',
      conversationId: 'conv_3',
      senderType: 'CUSTOMER',
      senderName: 'ဒေါ်လှလှဝင်း',
      type: 'TEXT',
      content: 'အဝတ်အထည် လက္ကား အထည် ၅၀ မှာထားတာ ငွေလွှဲပြေစာ ပို့ပေးထားပါတယ်ရှင်။',
      isInternal: false,
      createdAt: new Date(Date.now() - 50 * 60000).toISOString(),
    },
    {
      id: 'm7',
      conversationId: 'conv_3',
      senderType: 'AGENT',
      senderName: 'မသူဇာ',
      type: 'TEXT',
      content: 'ဟုတ်ကဲ့ပါ အန်တီရှင်၊ စလစ်လက်ခံရရှိပြီး စစ်ဆေးအတည်ပြုပြီးပါပြီရှင်။ ပစ္စည်းများကို ဒီနေ့ ညနေ အောင်မင်္ဂလာ အဝေးပြေးဂိတ်သို့ တင်ပို့ပေးပါမည်ရှင့်။ 🙏',
      isInternal: false,
      createdAt: new Date(Date.now() - 40 * 60000).toISOString(),
    },
  ],
  conv_4: [
    {
      id: 'm8',
      conversationId: 'conv_4',
      senderType: 'CUSTOMER',
      senderName: 'TikTok User 99',
      type: 'TEXT',
      content: 'ဒီနေ့ live လွှင့်ထားတဲ့ ဖိနပ် ဈေးဘယ်လောက်လဲဗျ?',
      isInternal: false,
      createdAt: new Date(Date.now() - 125 * 60000).toISOString(),
    },
    {
      id: 'm9',
      conversationId: 'conv_4',
      senderType: 'BOT',
      senderName: 'ChateChat AI Bot',
      type: 'TEXT',
      content: 'ဟုတ်ကဲ့ မင်္ဂလာပါခင်ဗျာ! ဒီနေ့ TikTok Live မှာ မိတ်ဆက်ပေးထားသော Sneaker ဖိနပ်လေးကတော့ အထူးပရိုမိုးရှင်းအနေဖြင့် ၂၈၀၀၀ ကျပ် ဖြစ်ပါသည်ခင်ဗျာ။ Size 39 မှ 44 အထိ stock အသင့်ရှိပါသည်ခင်ဗျာ။ 👟',
      isInternal: false,
      createdAt: new Date(Date.now() - 124 * 60000).toISOString(),
    },
    {
      id: 'm10',
      conversationId: 'conv_4',
      senderType: 'CUSTOMER',
      senderName: 'TikTok User 99',
      type: 'TEXT',
      content: 'လူနဲ့ပြောချင်တယ်ဗျ.. အော်ဒါအရေးကြီးတင်ချင်လို့ admin ခေါ်ပေးပါ',
      isInternal: false,
      createdAt: new Date(Date.now() - 120 * 60000).toISOString(),
    },
    {
      id: 'm11',
      conversationId: 'conv_4',
      senderType: 'BOT',
      senderName: 'ChateChat System',
      type: 'TEXT',
      content: 'ဟုတ်ကဲ့ပါခင်ဗျာ။ လူကြီးမင်းအား အသေးစိတ် ကူညီဆောင်ရွက်ပေးနိုင်ရန် တာဝန်ကျ အရောင်းကိုယ်စားလှယ် (Customer Support Agent) ထံသို့ ချက်ချင်း လွှဲပြောင်းပေးလိုက်ပါပြီခင်ဗျာ။ ခဏလေး စောင့်ဆိုင်းပေးပါရှင့်/ခင်ဗျာ။ 🙏',
      isInternal: false,
      createdAt: new Date(Date.now() - 119 * 60000).toISOString(),
    },
  ],
};

// Web Audio Alert Chime for Incoming Customer Messages & Mobile Notifications
let sharedAudioCtx: AudioContext | null = null;
const notifiedMsgIds = new Set<string>();
const recentNotifByContent = new Map<string, number>();

const playAlertChime = (title?: string, messageText?: string, messageId?: string) => {
  try {
    if (typeof window === 'undefined') return;

    const cleanId = messageId ? String(messageId).trim() : '';
    if (cleanId) {
      if (notifiedMsgIds.has(cleanId)) return;
      if (notifiedMsgIds.size > 2000) notifiedMsgIds.clear();
      notifiedMsgIds.add(cleanId);
    }

    const cleanTitle = (title || 'ChateChat (ချိတ်ချက်)').trim();
    const cleanBody = (messageText || 'မက်ဆေ့ခ်ျအသစ် ရောက်ရှိလာပါသည်').trim();
    const dedupeKey = `${cleanTitle}|${cleanBody}`;
    const nowMs = Date.now();
    recentNotifByContent.forEach((ts, k) => {
      if (nowMs - ts > 60000) recentNotifByContent.delete(k);
    });
    const prevSameTs = recentNotifByContent.get(dedupeKey);
    if (prevSameTs && nowMs - prevSameTs < 10000) {
      return;
    }
    recentNotifByContent.set(dedupeKey, nowMs);

    // 1. Android Native APK Bridge (Handles notification + system sound + vibration once)
    if ((window as any).AndroidNativeAudio) {
      try {
        if (typeof (window as any).AndroidNativeAudio.showNotificationWithId === 'function') {
          (window as any).AndroidNativeAudio.showNotificationWithId(cleanId, cleanTitle, cleanBody);
        } else if (typeof (window as any).AndroidNativeAudio.showNotification === 'function') {
          (window as any).AndroidNativeAudio.showNotification(cleanTitle, cleanBody);
        } else if (typeof (window as any).AndroidNativeAudio.playNotificationSound === 'function') {
          (window as any).AndroidNativeAudio.playNotificationSound();
        }
      } catch (nativeErr) {
        console.warn('AndroidNativeAudio failed:', nativeErr);
      }
      return;
    }

    // 2. Mobile Web / Browser haptic vibration fallback
    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      try {
        navigator.vibrate([120, 60, 140]);
      } catch {}
    }

    // 3. Web Audio Context Synthesizer (2-Tone chime: G5 784Hz -> C6 1046.5Hz)
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
      sharedAudioCtx = new AudioCtx();
    }
    const ctx = sharedAudioCtx;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }

    const now = ctx.currentTime;
    
    // First tone
    const osc1 = ctx.createOscillator();
    const gain1 = ctx.createGain();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(783.99, now);
    gain1.gain.setValueAtTime(0.20, now);
    gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
    osc1.connect(gain1);
    gain1.connect(ctx.destination);
    osc1.start(now);
    osc1.stop(now + 0.16);

    // Second tone (higher pitch)
    const osc2 = ctx.createOscillator();
    const gain2 = ctx.createGain();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(1046.50, now + 0.12);
    gain2.gain.setValueAtTime(0.24, now + 0.12);
    gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.40);
    osc2.connect(gain2);
    gain2.connect(ctx.destination);
    osc2.start(now + 0.12);
    osc2.stop(now + 0.40);
  } catch {}
};

if (typeof window !== 'undefined') {
  (window as any).playAlertChime = playAlertChime;
  // Unlock audio on first touch/click
  const unlockAudio = () => {
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (AudioCtx && (!sharedAudioCtx || sharedAudioCtx.state === 'suspended')) {
        if (!sharedAudioCtx) sharedAudioCtx = new AudioCtx();
        sharedAudioCtx.resume().catch(() => {});
      }
    } catch {}
    window.removeEventListener('click', unlockAudio);
    window.removeEventListener('touchstart', unlockAudio);
  };
  window.addEventListener('click', unlockAudio, { once: true });
  window.addEventListener('touchstart', unlockAudio, { once: true });
}

export default function InboxPage() {
  const [activeNav, setActiveNav] = useState('inbox');
  const [activeFilter, setActiveFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const activeConvIdRef = useRef<string | null>(activeConversationId);
  const hasInitializedChatsRef = useRef<boolean>(false);
  const deletedChatsRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    activeConvIdRef.current = activeConversationId;
  }, [activeConversationId]);
  const [lang, setLang] = useState<Language>('my');
  const langHydratedRef = useRef(false);
  useEffect(() => {
    try {
      const savedLang = localStorage.getItem('chatechat_lang');
      if (savedLang === 'en' || savedLang === 'my') {
        setLang(savedLang);
      }
    } catch {}
    langHydratedRef.current = true;
  }, []);
  useEffect(() => {
    if (!langHydratedRef.current) return;
    try {
      localStorage.setItem('chatechat_lang', lang);
    } catch {}
  }, [lang]);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [showMobileProfile, setShowMobileProfile] = useState(false);
  const [showProfileModal, setShowProfileModal] = useState(false);
  const [profileInitialTab, setProfileInitialTab] = useState<'info' | 'password'>('info');
  const [actionMenuConvId, setActionMenuConvId] = useState<string | null>(null);
  const [statusToast, setStatusToast] = useState<string | null>(null);
  const statusToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [appUpdateState, setAppUpdateState] = useState<{
    status: string;
    versionName?: string;
    progress?: number;
    message?: string;
  } | null>(null);

  const showToastMessage = (msg: string) => {
    setStatusToast(msg);
    if (statusToastTimerRef.current) clearTimeout(statusToastTimerRef.current);
    statusToastTimerRef.current = setTimeout(() => {
      setStatusToast(null);
    }, 2500);
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    (window as any).__chatechatOnUpdateEvent = (ev: any) => {
      if (!ev || !ev.status) return;
      if (ev.status === 'up_to_date') {
        showToastMessage(ev.message || 'နောက်ဆုံးဗားရှင်း ဖြစ်နေပါပြီ');
        setAppUpdateState(null);
        return;
      }
      if (ev.status === 'error') {
        showToastMessage(ev.message || 'Update စစ်ဆေးမှု မအောင်မြင်ပါ');
        setAppUpdateState(null);
        return;
      }
      setAppUpdateState(ev);
    };
    return () => {
      delete (window as any).__chatechatOnUpdateEvent;
    };
  }, []);

  const activeNavRef = useRef(activeNav);
  activeNavRef.current = activeNav;
  const isMobileMenuOpenRef = useRef(isMobileMenuOpen);
  isMobileMenuOpenRef.current = isMobileMenuOpen;
  const showMobileProfileRef = useRef(showMobileProfile);
  showMobileProfileRef.current = showMobileProfile;
  const showProfileModalRef = useRef(showProfileModal);
  showProfileModalRef.current = showProfileModal;
  const actionMenuConvIdRef = useRef(actionMenuConvId);
  actionMenuConvIdRef.current = actionMenuConvId;
  const chatOverlayCloseRef = useRef<(() => boolean) | null>(null);

  // Responsive: On mobile screens upon initial load, show conversation list instead of defaulting to a selected chat
  useEffect(() => {
    if (typeof window !== 'undefined' && window.innerWidth < 1024) {
      setActiveConversationId(null);
    }
    // Prompt Android system notification permission on mobile APK launch
    if (typeof window !== 'undefined' && (window as any).AndroidNativeAudio?.requestNotificationPermission) {
      try {
        (window as any).AndroidNativeAudio.requestNotificationPermission();
      } catch {}
    }
  }, []);

  // Handle Android hardware/gesture Back & Mobile browser back navigation
  useEffect(() => {
    if (typeof window === 'undefined') return;

    (window as any).__chatechatHandleBack = () => {
      if (chatOverlayCloseRef.current && chatOverlayCloseRef.current()) {
        return true;
      }
      if (showProfileModalRef.current) {
        setShowProfileModal(false);
        return true;
      }
      if (showMobileProfileRef.current) {
        setShowMobileProfile(false);
        return true;
      }
      if (isMobileMenuOpenRef.current) {
        setIsMobileMenuOpen(false);
        return true;
      }
      if (actionMenuConvIdRef.current) {
        setActionMenuConvId(null);
        return true;
      }
      if (activeNavRef.current === 'inbox' && activeConvIdRef.current) {
        setActiveConversationId(null);
        activeConvIdRef.current = null;
        return true;
      }
      if (activeNavRef.current !== 'inbox') {
        setActiveNav('inbox');
        return true;
      }
      return false;
    };

    const handlePopState = () => {
      if (showMobileProfileRef.current) {
        setShowMobileProfile(false);
        return;
      }
      if (actionMenuConvIdRef.current) {
        setActionMenuConvId(null);
        return;
      }
      if (activeNavRef.current === 'inbox' && activeConvIdRef.current) {
        setActiveConversationId(null);
        activeConvIdRef.current = null;
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      delete (window as any).__chatechatHandleBack;
    };
  }, []);

  // Authentication State for Frontend
  const [currentUser, setCurrentUser] = useState<{
    id?: string;
    name?: string;
    email?: string;
    role?: string;
    organizationId?: string;
    organizationName?: string;
    teamCode?: string;
  } | null>(null);
  const [authToken, setAuthTokenState] = useState<string>('');
  const [reauthNotice, setReauthNotice] = useState<string | null>(null);
  const [prefillIdentifier, setPrefillIdentifier] = useState<string>('');
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [authLoaded, setAuthLoaded] = useState<boolean>(false);

  // Multi-tenant organization isolation namespaces
  const userStorageKey = (currentUser?.email || currentUser?.name || 'guest')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_');
  const orgId = currentUser?.organizationId || (currentUser?.name?.toLowerCase().includes('royal') || currentUser?.name?.toLowerCase() === 'mexes' ? 'org_royal' : `org_${userStorageKey}`);
  const convStorageKey = `chatechat_convs_${orgId}`;
  const msgStorageKey = `chatechat_msgs_${orgId}`;
  const channelStorageKey = `chatechat_channels_${orgId}`;
  const readStorageKey = `chatechat_read_chats_${orgId}`;
  const readChatIdsRef = useRef<Set<string>>(new Set());

  // Pagination & CRM State
  const [convNextCursor, setConvNextCursor] = useState<string | null>(null);
  const [hasMoreConvs, setHasMoreConvs] = useState<boolean>(false);
  const [isLoadingMoreConvs, setIsLoadingMoreConvs] = useState<boolean>(false);
  const [msgCursorByConv, setMsgCursorByConv] = useState<Record<string, string | null>>({});
  const [msgHasMoreByConv, setMsgHasMoreByConv] = useState<Record<string, boolean>>({});
  const [isLoadingOlderMsgs, setIsLoadingOlderMsgs] = useState<boolean>(false);
  const [crmCustomers, setCrmCustomers] = useState<Customer[]>([]);

  // Register and start native Android 24/7 background sync & FCM registration
  useEffect(() => {
    if (!isAuthenticated || !authToken) return;
    if (typeof window !== 'undefined' && (window as any).AndroidNativeAudio?.startBackgroundSync) {
      try {
        (window as any).AndroidNativeAudio.startBackgroundSync(getApiBaseUrl(), orgId, authToken);
      } catch {
        try {
          (window as any).AndroidNativeAudio.startBackgroundSync(getApiBaseUrl(), orgId);
        } catch {}
      }
    }
  }, [orgId, authToken, isAuthenticated]);

  // Listen for native Android FCM Token bridge callbacks
  useEffect(() => {
    if (typeof window === 'undefined') return;
    (window as any).__chatechatOnFcmToken = (fcmToken: string) => {
      if (!fcmToken || !getAuthToken()) return;
      authFetch(`${getApiBaseUrl()}/api/v1/push/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: fcmToken,
          platform: 'ANDROID',
          organizationId: orgId,
        }),
      }).catch(() => {});
    };
    return () => {
      delete (window as any).__chatechatOnFcmToken;
    };
  }, [orgId]);

  useEffect(() => {
    try {
      const saved = localStorage.getItem(readStorageKey);
      if (saved) {
        const arr = JSON.parse(saved);
        if (Array.isArray(arr)) readChatIdsRef.current = new Set(arr);
      }
    } catch {}
  }, [readStorageKey]);

  // Customer List with rich data
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [messages, setMessages] = useState<Record<string, Message[]>>({});

  // Load Session & JWT Token on Mount + Listen for 401 unauthorized events
  useEffect(() => {
    const loadSession = () => {
      try {
        // Remove any legacy raw Telegram bot tokens from localStorage
        const keysToClean: string[] = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith('chatechat_telegram_token')) keysToClean.push(k);
        }
        keysToClean.forEach((k) => localStorage.removeItem(k));
      } catch {}

      try {
        const saved = localStorage.getItem('chatechat_agent_session');
        const token = getAuthToken();
        if (saved) {
          const user = JSON.parse(saved);
          if (!user.organizationId) {
            user.organizationId = `org_${(user.name || 'user').toLowerCase().replace(/[^a-z0-9]/g, '_')}`;
            user.organizationName = user.organizationName || `${user.name || 'User'}'s Shop`;
          }

          if (!isJwtFormat(token)) {
            // Preserve all local caches, ask user cleanly to log in once for new JWT security
            setPrefillIdentifier(user.email || user.name || '');
            setReauthNotice(
              'လုံခြုံရေး အဆင့်မြှင့်တင်ထားသဖြင့် တစ်ကြိမ်သာ ပြန်လည် Login ဝင်ပေးပါ — သင့်အကောင့်နှင့် Chat Data များ လုံးဝမပျောက်ပါ'
            );
            setCurrentUser(null);
            setAuthTokenState('');
            setIsAuthenticated(false);
            return;
          }

          setCurrentUser(user);
          setAuthTokenState(token);
          setReauthNotice(null);
          setIsAuthenticated(true);
        } else {
          setCurrentUser(null);
          setAuthTokenState('');
          setIsAuthenticated(false);
        }
      } catch {
        setIsAuthenticated(false);
      } finally {
        setAuthLoaded(true);
      }
    };

    loadSession();

    const handleUnauthorized = () => {
      try {
        const saved = localStorage.getItem('chatechat_agent_session');
        if (saved) {
          const u = JSON.parse(saved);
          setPrefillIdentifier(u?.email || u?.name || '');
        }
      } catch {}
      setReauthNotice(
        'Session သက်တမ်းကုန်ဆုံးသွားပါသဖြင့် ပြန်လည် Login ဝင်ပေးပါ — သင့် Chat Data များ လုံးဝမပျောက်ပါ'
      );
      setAuthTokenState('');
      setIsAuthenticated(false);
    };

    window.addEventListener('storage', loadSession);
    window.addEventListener('chatechat:unauthorized', handleUnauthorized);
    return () => {
      window.removeEventListener('storage', loadSession);
      window.removeEventListener('chatechat:unauthorized', handleUnauthorized);
    };
  }, []);

  const fetchCustomers = async () => {
    if (!getAuthToken()) return;
    try {
      const res = await authFetch(
        `${getApiBaseUrl()}/api/v1/chat/customers?organizationId=${encodeURIComponent(orgId)}`
      );
      const data = await res.json();
      if (data?.success && Array.isArray(data.data)) {
        setCrmCustomers(data.data);
      }
    } catch {}
  };

  const fetchCannedResponses = async () => {
    if (!getAuthToken()) return;
    try {
      const res = await authFetch(
        `${getApiBaseUrl()}/api/v1/chat/canned-responses?organizationId=${encodeURIComponent(orgId)}`
      );
      const data = await res.json();
      if (data?.success && Array.isArray(data.data) && data.data.length > 0) {
        setCannedResponses(data.data);
      }
    } catch {}
  };

  const handleCreateCanned = async (item: { shortcut: string; title: string; content: string }) => {
    const res = await authFetch(`${getApiBaseUrl()}/api/v1/chat/canned-responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ organizationId: orgId, ...item }),
    });
    const json = await res.json();
    if (!res.ok || !json?.success) {
      throw new Error(json?.error || 'Failed to save quick reply');
    }
    await fetchCannedResponses();
  };

  const handleDeleteCanned = async (id: string) => {
    const res = await authFetch(
      `${getApiBaseUrl()}/api/v1/chat/canned-responses/${encodeURIComponent(id)}?organizationId=${encodeURIComponent(orgId)}`,
      { method: 'DELETE' }
    );
    if (res.ok) {
      setCannedResponses((prev) => prev.filter((c) => c.id !== id));
    }
  };

  const fetchQuotaDetails = async () => {
    if (!getAuthToken()) return;
    try {
      const res = await authFetch(
        `${getApiBaseUrl()}/api/v1/chat/channels/quota?organizationId=${encodeURIComponent(orgId)}`
      );
      const json = await res.json();
      if (json?.success && json.data) {
        setQuotaDetails(json.data);
        if (typeof json.data.activeChannelsCount === 'number') {
          setActiveChannelsCount(json.data.activeChannelsCount);
        }
      }
    } catch {}
  };

  const fetchConversations = async (cursor?: string) => {
    if (!getAuthToken()) return;
    if (cursor) setIsLoadingMoreConvs(true);
    try {
      const url = `${getApiBaseUrl()}/api/v1/chat/conversations?organizationId=${encodeURIComponent(
        orgId
      )}&filter=including_resolved&limit=30${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await authFetch(url);
      const data = await res.json();
      if (data?.success && Array.isArray(data.data)) {
        const fetchedConvs: Conversation[] = data.data.map((rawConv: any, idx: number) => ({
          ...rawConv,
          id: rawConv.id || `conv_${idx}`,
          channelType: rawConv.channelType || 'TELEGRAM',
          unreadCount:
            activeConvIdRef.current === rawConv.id || readChatIdsRef.current.has(rawConv.id)
              ? 0
              : rawConv.unreadCount ?? 0,
          customer: rawConv.customer || {
            id: rawConv.customerId || `cust_${idx}`,
            name: rawConv.customerName || 'Telegram Customer',
            phone: '',
            tags: ['Customer'],
            totalOrders: 0,
            totalSpentMmk: 0,
            identities: [],
          },
        }));

        setConversations((prev) => {
          const mergedMap = new Map<string, Conversation>();
          if (cursor) {
            prev.forEach((c) => mergedMap.set(c.id, c));
          }
          fetchedConvs.forEach((c) => {
            const deletedAt = deletedChatsRef.current.get(c.id);
            const convTime = c.lastMessageAt ? new Date(c.lastMessageAt).getTime() : 0;
            if (deletedAt && convTime <= deletedAt + 2000) return;
            mergedMap.set(c.id, c);
          });
          if (!cursor) {
            // Preserve local-only simulated threads if any exist in state
            prev.forEach((c) => {
              if (c.id.startsWith('conv_inbound_') && !mergedMap.has(c.id)) {
                mergedMap.set(c.id, c);
              }
            });
          }
          const next = Array.from(mergedMap.values()).sort((a, b) => {
            const tA = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : 0;
            const tB = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : 0;
            return tB - tA;
          });
          try {
            localStorage.setItem(convStorageKey, JSON.stringify(next));
          } catch {}
          return next;
        });

        setConvNextCursor(data.nextCursor || null);
        setHasMoreConvs(!!data.hasMore);
        hasInitializedChatsRef.current = true;
      }
    } catch {
    } finally {
      if (cursor) setIsLoadingMoreConvs(false);
    }
  };

  const fetchMessagesForConversation = async (convId: string, cursor?: string) => {
    if (!convId || !getAuthToken()) return;
    if (cursor) setIsLoadingOlderMsgs(true);
    try {
      const url = `${getApiBaseUrl()}/api/v1/chat/conversations/${encodeURIComponent(
        convId
      )}/messages?limit=40${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await authFetch(url);
      const data = await res.json();
      if (data?.success && Array.isArray(data.data)) {
        const fetchedMsgs: Message[] = data.data;
        setMessages((prev) => {
          const existing = prev[convId] || [];
          const msgMap = new Map<string, Message>();
          if (cursor) {
            fetchedMsgs.forEach((m) => msgMap.set(m.id, m));
            existing.forEach((m) => msgMap.set(m.id, m));
          } else {
            fetchedMsgs.forEach((m) => msgMap.set(m.id, m));
            // Keep very recent pending optimistic local messages
            const now = Date.now();
            existing.forEach((m) => {
              if (m.id.startsWith('m_') && now - new Date(m.createdAt).getTime() < 20000) {
                const alreadyExists = fetchedMsgs.some(
                  (fm) =>
                    fm.id === m.id ||
                    (m.clientMessageId && fm.clientMessageId === m.clientMessageId)
                );
                if (!alreadyExists) msgMap.set(m.id, m);
              }
            });
          }
          const combined = Array.from(msgMap.values()).sort(
            (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
          );
          const next = { ...prev, [convId]: combined };
          try {
            localStorage.setItem(msgStorageKey, JSON.stringify(next));
          } catch {}
          return next;
        });

        setMsgCursorByConv((prev) => ({ ...prev, [convId]: data.nextCursor || null }));
        setMsgHasMoreByConv((prev) => ({ ...prev, [convId]: !!data.hasMore }));
      }
    } catch {
    } finally {
      if (cursor) setIsLoadingOlderMsgs(false);
    }
  };

  // Hydrate cached conversations immediately and perform initial REST sync (Socket.IO drives live updates)
  useEffect(() => {
    if (!currentUser || !isAuthenticated || !authToken) return;

    try {
      const savedConvs = localStorage.getItem(convStorageKey);
      const savedMsgs = localStorage.getItem(msgStorageKey);

      const isDemoOrg = orgId === 'org_demo';
      let initialConvs: Conversation[] = savedConvs
        ? JSON.parse(savedConvs)
        : isDemoOrg
        ? INITIAL_CONVERSATIONS
        : [];
      const initialMsgs: Record<string, Message[]> = savedMsgs
        ? JSON.parse(savedMsgs)
        : isDemoOrg
        ? INITIAL_MESSAGES
        : {};

      if (Array.isArray(initialConvs)) {
        initialConvs = initialConvs
          .filter((c) => isDemoOrg || !['conv_1', 'conv_2', 'conv_3', 'conv_4'].includes(c.id))
          .map((c, idx) => ({
            ...c,
            id: c.id || `conv_${idx}`,
            unreadCount: c.unreadCount ?? 0,
            customer: {
              id: c.customer?.id || c.customerId || `cust_${idx}`,
              name: c.customer?.name || (c as any).customerName || 'Telegram Customer',
              phone: c.customer?.phone || (c as any).phone || '',
              address: c.customer?.address || '',
              city: c.customer?.city || '',
              totalOrders: c.customer?.totalOrders ?? 0,
              totalSpentMmk: c.customer?.totalSpentMmk ?? 0,
              tags: c.customer?.tags || ['Customer'],
              identities: c.customer?.identities || [],
            },
          }));
      } else {
        initialConvs = [];
      }

      setConversations(initialConvs);
      setMessages(initialMsgs);
      if (initialConvs.length > 0 && typeof window !== 'undefined' && window.innerWidth >= 1024) {
        const firstId = initialConvs[0].id;
        setActiveConversationId(firstId);
        fetchMessagesForConversation(firstId);
      }

      // Sync Telegram bot status cleanly
      authFetch(`${getApiBaseUrl()}/api/v1/webhooks/telegram/status?organizationId=${encodeURIComponent(orgId)}`)
        .then((r) => r.json())
        .then((status) => {
          try {
            const savedCh = localStorage.getItem(channelStorageKey);
            let list = savedCh ? JSON.parse(savedCh) : null;
            if (!Array.isArray(list) || list.length === 0) {
              list = getInitialChannels(lang === 'my', getApiBaseUrl());
            }
            const tgIdx = list.findIndex((c: any) => c.type === 'TELEGRAM');
            if (tgIdx >= 0 && status?.success) {
              if (status.isActive && status.botUsername) {
                list[tgIdx].isActive = true;
                list[tgIdx].accountName = status.botUsername;
              } else if (!status.isActive) {
                list[tgIdx].isActive = false;
                list[tgIdx].accountName = lang === 'my' ? 'မချိတ်ဆက်ရသေးပါ' : 'Not Connected';
              }
              localStorage.setItem(channelStorageKey, JSON.stringify(list));
            }
          } catch {}
        })
        .catch(() => {});

      fetchConversations();
      fetchQuotaDetails();
      fetchCustomers();
      fetchCannedResponses();

      // Request Web Notification permission when not inside Android APK
      if (typeof window !== 'undefined' && !(window as any).AndroidNativeAudio && 'Notification' in window) {
        if (Notification.permission === 'default') {
          Notification.requestPermission().catch(() => {});
        }
      }

      let lastResumeSyncAt = 0;
      const syncOnResume = () => {
        const now = Date.now();
        if (now - lastResumeSyncAt < 2000) return;
        lastResumeSyncAt = now;
        fetchConversations();
        if (activeConvIdRef.current) {
          fetchMessagesForConversation(activeConvIdRef.current);
        }
      };

      const handleVisibility = () => {
        if (document.visibilityState === 'visible') {
          syncOnResume();
        }
      };
      document.addEventListener('visibilitychange', handleVisibility);
      window.addEventListener('focus', syncOnResume);

      // Gentle 45s safety resync fallback (no 2.5s aggressive polling!)
      const safetySyncInterval = setInterval(() => {
        fetchConversations();
      }, 45000);

      return () => {
        document.removeEventListener('visibilitychange', handleVisibility);
        window.removeEventListener('focus', syncOnResume);
        clearInterval(safetySyncInterval);
      };
    } catch (e) {
      console.error('Failed to initialize workspace conversations:', e);
    }
  }, [currentUser, isAuthenticated, authToken, orgId]);

  const extractTgChatId = (conv?: Conversation | null, fallbackId?: string | null) => {
    const raw = conv?.externalThreadId || fallbackId || '';
    const stripped = raw.replace(/^conv_tg_/, '').replace(/^tg_/, '');
    return stripped.includes('__') ? stripped.split('__').pop() || stripped : stripped;
  };

  // 3-Minute Agent Inactivity Auto-Handback to Bot
  useEffect(() => {
    const IDLE_TIMEOUT_MS = 3 * 60 * 1000; // 3 minutes

    const checkInactivity = () => {
      const now = Date.now();
      let hasChanges = false;

      setConversations((prev) => {
        const updated = prev.map((c) => {
          if (c.handoverStatus === 'TRANSFERRED_TO_AGENT') {
            const lastAgentTime = (c as any).lastAgentMessageAt
              ? new Date((c as any).lastAgentMessageAt).getTime()
              : (c.lastMessageAt ? new Date(c.lastMessageAt).getTime() : 0);

            if (lastAgentTime > 0 && now - lastAgentTime >= IDLE_TIMEOUT_MS) {
              hasChanges = true;

              // Insert system notice
              const autoNoticeMsg: Message = {
                id: `sys_idle_${Date.now()}_${c.id}`,
                conversationId: c.id,
                senderType: 'SYSTEM',
                senderName: 'ChateChat System',
                type: 'TEXT',
                content: '🤖 အေးဂျင့် ၃ မိနစ်ခန့် မအားလပ်သဖြင့် AI Bot သို့ အလိုအလျောက် ပြန်လည်လွှဲပြောင်းပေးလိုက်ပါသည်',
                isInternal: true,
                createdAt: new Date().toISOString(),
              };

              setMessages((mPrev) => {
                const nextM = {
                  ...mPrev,
                  [c.id]: [...(mPrev[c.id] || []), autoNoticeMsg],
                };
                try { localStorage.setItem(msgStorageKey, JSON.stringify(nextM)); } catch {}
                return nextM;
              });

              // Notify backend if Telegram
              if (c.channelType === 'TELEGRAM') {
                const tgChatId = extractTgChatId(c, c.id);
                if (tgChatId) {
                  authFetch(`${getApiBaseUrl()}/api/v1/webhooks/telegram/resolve`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ chatId: tgChatId, convId: c.id, organizationId: orgId, isAutoHandback: true, markResolved: false }),
                  }).catch(() => {});
                }
              }

              return {
                ...c,
                handoverStatus: 'BOT_HANDLING' as HandoverStatus,
              };
            }
          }
          return c;
        });

        if (hasChanges) {
          try { localStorage.setItem(convStorageKey, JSON.stringify(updated)); } catch {}
          return updated;
        }
        return prev;
      });
    };

    const interval = setInterval(checkInactivity, 15000);
    return () => clearInterval(interval);
  }, [convStorageKey, msgStorageKey]);

  const handleLoginSuccess = (user: {
    id: string;
    name: string;
    email: string;
    role: string;
    phone?: string;
    organizationId?: string;
    organizationName?: string;
    teamCode?: string;
  }) => {
    localStorage.setItem('chatechat_agent_session', JSON.stringify(user));
    setAuthTokenState(getAuthToken());
    setReauthNotice(null);
    setCurrentUser(user);
    setIsAuthenticated(true);
  };

  const handleLogout = () => {
    if (confirm('စနစ်ထဲမှ ထွက်ခွာမည် သေချာပါသလား?')) {
      localStorage.removeItem('chatechat_agent_session');
      clearAuthToken();
      setAuthTokenState('');
      setCurrentUser(null);
      setIsAuthenticated(false);
    }
  };

  const [cannedResponses, setCannedResponses] = useState<CannedResponse[]>([
    {
      id: 'cr_1',
      shortcut: '/kpay',
      title: 'KBZPay အကောင့်',
      content: 'KBZPay: 09987654321 (ဒေါ်စုစုဝင်း) သို့ ငွေလွှဲပြီးပါက ပြေစာ screenshot လေး ပို့ပေးပါခင်ဗျာ။',
      tags: ['kpay'],
    },
    {
      id: 'cr_2',
      shortcut: '/wave',
      title: 'WavePay အကောင့်',
      content: 'WavePay: 09987654321 (ဒေါ်စုစုဝင်း) သို့ ငွေလွှဲပေးပို့နိုင်ပါသည်ခင်ဗျာ။',
      tags: ['wave'],
    },
    {
      id: 'cr_3',
      shortcut: '/deli',
      title: 'ရန်ကုန် ပို့ခ (COD)',
      content: 'ရန်ကုန်မြို့တွင်း ပို့ခ ၂၅၀၀ ကျပ် ဖြစ်ပြီး ၁ ရက် မှ ၂ ရက် အတွင်း အိမ်အရောက်ပို့ပေးပါသည်ခင်ဗျာ။ (အိမ်ရောက်ငွေချေ Cash On Delivery ရရှိပါသည်)',
      tags: ['deli'],
    },
    {
      id: 'cr_4',
      shortcut: '/mandalay',
      title: 'မန္တလေး ပို့ခ',
      content: 'မန္တလေးမြို့တွင်း ပို့ခ ၃၅၀၀ ကျပ် ဖြစ်ပါသည်။ အခြားနယ်မြို့များအတွက် ကားဂိတ်ချောပို့ဖြင့် ပို့ဆောင်ပေးပါသည်ခင်ဗျာ။',
      tags: ['deli'],
    },
    {
      id: 'cr_5',
      shortcut: '/acc',
      title: 'ဘဏ်အကောင့်များ အားလုံး',
      content: 'KBZ Bank: 0123456789\nCB Bank: 9876543210\nAYA Bank: 1122334455\n(အကောင့်အမည်: ဆိုင်ငွေလက်ခံအကောင့်)',
      tags: ['bank'],
    },
  ]);

  const [typingByConv, setTypingByConv] = useState<Record<string, string[]>>({});
  const [searchMessageHits, setSearchMessageHits] = useState<
    { id: string; conversationId: string; content: string; customerName: string; createdAt: string }[]
  >([]);
  const [isSearchingMessages, setIsSearchingMessages] = useState<boolean>(false);

  // Debounced full-text message search across PostgreSQL history
  useEffect(() => {
    const q = searchQuery.trim();
    if (!isAuthenticated || q.length < 2) {
      setSearchMessageHits([]);
      setIsSearchingMessages(false);
      return;
    }

    setIsSearchingMessages(true);
    const timer = setTimeout(() => {
      authFetch(
        `${getApiBaseUrl()}/api/v1/chat/search?organizationId=${encodeURIComponent(orgId)}&q=${encodeURIComponent(q)}&limit=15`
      )
        .then((r) => r.json())
        .then((json) => {
          if (json?.success && json?.data && Array.isArray(json.data.messages)) {
            setSearchMessageHits(json.data.messages);
          }
        })
        .catch(() => {})
        .finally(() => setIsSearchingMessages(false));
    }, 350);

    return () => clearTimeout(timer);
  }, [searchQuery, orgId, isAuthenticated]);

  // Dynamic quota details loaded from backend & connected channels
  const [activeChannelsCount, setActiveChannelsCount] = useState<number>(0);
  const [quotaDetails, setQuotaDetails] = useState<ChannelQuotaDetails>({
    maxChannels: 3,
    activeChannelsCount: 0,
    remainingSlots: 3,
    planConfig: {
      tier: 'TIER_3_CHANNELS',
      name: '3 Channels Pro Plan',
      priceMmk: 12000,
      maxChannels: 3,
    },
    channels: [
      { channelType: 'TELEGRAM', accountName: 'Telegram Bot API', isActive: false },
      { channelType: 'MESSENGER', accountName: 'Facebook Messenger', isActive: false },
      { channelType: 'VIBER', accountName: 'Viber Business & Bot', isActive: false },
      { channelType: 'TIKTOK', accountName: 'TikTok Direct Messages', isActive: false },
    ],
  });

  // Socket.IO hook for real-time live events (authenticated with JWT, isolated per organization)
  const { sendOutgoingMessage, joinConversation, emitTyping } = useSocket({
    organizationId: orgId,
    agentId: currentUser?.id || 'agent_1',
    token: isAuthenticated ? authToken : null,
    onReconnect: () => {
      fetchConversations();
      if (activeConvIdRef.current) {
        fetchMessagesForConversation(activeConvIdRef.current);
      }
    },
    onAgentTyping: (data) => {
      if (!data?.conversationId || !data?.agentName) return;
      if (data.agentId && data.agentId === currentUser?.id) return;
      const convId = data.conversationId;
      const name = data.agentName;
      setTypingByConv((prev) => {
        const list = prev[convId] || [];
        if (data.isTyping === false) {
          return { ...prev, [convId]: list.filter((n) => n !== name) };
        }
        if (list.includes(name)) return prev;
        return { ...prev, [convId]: [...list, name] };
      });
      if (data.isTyping !== false) {
        setTimeout(() => {
          setTypingByConv((prev) => {
            const list = prev[convId] || [];
            if (!list.includes(name)) return prev;
            return { ...prev, [convId]: list.filter((n) => n !== name) };
          });
        }, 4000);
      }
    },
    onMessageDelivered: (data) => {
      if (!data?.conversationId) return;
      const convId = data.conversationId;
      setMessages((prev) => {
        const list = prev[convId];
        if (!list) return prev;
        const updated = list.map((m) =>
          (data.messageId && m.id === data.messageId) ||
          (data.clientMessageId && (m.id === data.clientMessageId || m.clientMessageId === data.clientMessageId))
            ? { ...m, status: 'delivered' as const }
            : m
        );
        return { ...prev, [convId]: updated };
      });
    },
    onIncomingMessage: (data) => {
      const { message, conversation } = data;
      if (!message || !message.conversationId) return;

      // Isolate across organizations
      if (
        conversation?.organizationId &&
        conversation.organizationId.toLowerCase() !== orgId.toLowerCase() &&
        conversation.organizationId !== 'all'
      ) {
        return;
      }

      const convId = message.conversationId;
      const deletedAt = deletedChatsRef.current.get(convId);
      const msgTime = message.createdAt ? new Date(message.createdAt).getTime() : Date.now();
      if (deletedAt && msgTime <= deletedAt + 2000) {
        return;
      }

      if (message.senderType === 'CUSTOMER' && !notifiedMsgIds.has(message.id)) {
        const notifTitle = conversation?.customer?.name || message.senderName || 'Customer';
        playAlertChime(notifTitle, message.content, message.id);

        // Browser notification when web tab is hidden
        if (
          typeof window !== 'undefined' &&
          !(window as any).AndroidNativeAudio &&
          typeof document !== 'undefined' &&
          document.hidden &&
          'Notification' in window &&
          Notification.permission === 'granted'
        ) {
          try {
            new Notification(notifTitle, { body: message.content || 'မက်ဆေ့ခ်ျအသစ် ရောက်ရှိလာပါသည်' });
          } catch {}
        }
      }

      const isCurrentlyActive = activeConvIdRef.current === convId;

      setMessages((prev) => {
        const currentList = prev[convId] || [];
        const isDuplicate = currentList.some(
          (m) =>
            m.id === message.id ||
            (m.senderType === message.senderType &&
              m.content?.trim() === message.content?.trim() &&
              Math.abs(new Date(m.createdAt).getTime() - new Date(message.createdAt).getTime()) < 15000)
        );
        if (isDuplicate) return prev;
        const next = {
          ...prev,
          [convId]: [...currentList, message],
        };
        try { localStorage.setItem(msgStorageKey, JSON.stringify(next)); } catch {}
        return next;
      });
      if (conversation && conversation.id) {
        if (!isCurrentlyActive) {
          readChatIdsRef.current.delete(conversation.id);
          try {
            localStorage.setItem(readStorageKey, JSON.stringify(Array.from(readChatIdsRef.current)));
          } catch {}
        }
        setConversations((prev) => {
          const exists = prev.some((c) => c.id === conversation.id);
          const next = exists
            ? prev.map((c) =>
                c.id === conversation.id
                  ? {
                      ...c,
                      status: (message.senderType === 'CUSTOMER' ? 'ACTIVE' : c.status) as ConversationStatus,
                      lastMessageSnippet: message.content,
                      lastMessageAt: message.createdAt,
                      unreadCount: isCurrentlyActive ? 0 : (c.unreadCount || 0) + (message.senderType === 'CUSTOMER' ? 1 : 0),
                      handoverStatus: conversation.handoverStatus || c.handoverStatus,
                    }
                  : c
              )
            : [{ ...conversation, status: 'ACTIVE' as ConversationStatus, unreadCount: isCurrentlyActive ? 0 : 1 }, ...prev];
          next.sort((a, b) => {
            const timeA = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : 0;
            const timeB = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : 0;
            return timeB - timeA;
          });
          try { localStorage.setItem(convStorageKey, JSON.stringify(next)); } catch {}
          return next;
        });
      }
    },
    onOutgoingMessage: (data: any) => {
      const { message, conversationId } = data;
      const convId = conversationId || message?.conversationId;
      if (!convId || !message) return;
      const clientMsgId = data.clientMessageId || message.clientMessageId;
      setMessages((prev) => {
        const currentList = prev[convId] || [];
        const matchIdx = currentList.findIndex(
          (m) =>
            m.id === message.id ||
            (clientMsgId && (m.id === clientMsgId || m.clientMessageId === clientMsgId)) ||
            (m.senderType === message.senderType &&
              m.content?.trim() === message.content?.trim() &&
              Math.abs(new Date(m.createdAt).getTime() - new Date(message.createdAt).getTime()) < 15000)
        );
        let nextList: Message[];
        if (matchIdx >= 0) {
          nextList = [...currentList];
          nextList[matchIdx] = { ...nextList[matchIdx], ...message, status: 'sent' };
        } else {
          nextList = [...currentList, message];
        }
        const next = {
          ...prev,
          [convId]: nextList,
        };
        try { localStorage.setItem(msgStorageKey, JSON.stringify(next)); } catch {}
        return next;
      });
      setConversations((prev) => {
        const next = prev.map((c) =>
          c.id === convId
            ? { ...c, lastMessageSnippet: message.content, lastMessageAt: message.createdAt }
            : c
        );
        try { localStorage.setItem(convStorageKey, JSON.stringify(next)); } catch {}
        return next;
      });
    },
    onMessageUpdated: (data: any) => {
      const convId = data?.conversationId || data?.message?.conversationId;
      const updatedMsg = data?.message;
      if (!convId || !updatedMsg?.id) return;
      setMessages((prev) => {
        const list = prev[convId];
        if (!list) return prev;
        const nextList = list.map((m) => (m.id === updatedMsg.id ? { ...m, ...updatedMsg } : m));
        const next = { ...prev, [convId]: nextList };
        try { localStorage.setItem(msgStorageKey, JSON.stringify(next)); } catch {}
        return next;
      });
      if (data?.lastMessageSnippet !== undefined) {
        setConversations((prev) => {
          const next = prev.map((c) =>
            c.id === convId
              ? {
                  ...c,
                  lastMessageSnippet: data.lastMessageSnippet,
                  ...(data.lastMessageAt ? { lastMessageAt: data.lastMessageAt } : {}),
                }
              : c
          );
          try { localStorage.setItem(convStorageKey, JSON.stringify(next)); } catch {}
          return next;
        });
      }
    },
    onMessageDeleted: (data: any) => {
      const convId = data?.conversationId;
      const deletedId = data?.messageId;
      if (!convId || !deletedId) return;
      setMessages((prev) => {
        const list = prev[convId];
        if (!list) return prev;
        const next = { ...prev, [convId]: list.filter((m) => m.id !== deletedId) };
        try { localStorage.setItem(msgStorageKey, JSON.stringify(next)); } catch {}
        return next;
      });
      if (data?.lastMessageSnippet !== undefined) {
        setConversations((prev) => {
          const next = prev.map((c) =>
            c.id === convId
              ? {
                  ...c,
                  lastMessageSnippet: data.lastMessageSnippet,
                  ...(data.lastMessageAt ? { lastMessageAt: data.lastMessageAt } : {}),
                }
              : c
          );
          try { localStorage.setItem(convStorageKey, JSON.stringify(next)); } catch {}
          return next;
        });
      }
    },
    onConversationAssigned: (data) => {
      setConversations((prev) => {
        const next = prev.map((c) =>
          c.id === data.conversationId
            ? {
                ...c,
                assignedAgent: data.assignedAgent,
                handoverStatus: 'TRANSFERRED_TO_AGENT' as HandoverStatus,
                status: 'ACTIVE' as ConversationStatus,
              }
            : c
        );
        try { localStorage.setItem(convStorageKey, JSON.stringify(next)); } catch {}
        return next;
      });
    },
    onConversationResolved: (data) => {
      setConversations((prev) => {
        const next = prev.map((c) =>
          c.id === data.conversationId ? { ...c, status: 'RESOLVED' as ConversationStatus, handoverStatus: 'RESOLVED' as HandoverStatus } : c
        );
        try { localStorage.setItem(convStorageKey, JSON.stringify(next)); } catch {}
        return next;
      });
    },
  });

  useEffect(() => {
    if (activeConversationId) {
      joinConversation(activeConversationId);
    }
  }, [activeConversationId]);

  // Auto-heal invalid activeConversationId on mobile/desktop
  useEffect(() => {
    if (activeConversationId && conversations.length > 0) {
      const exists = conversations.some((c) => c.id === activeConversationId);
      if (!exists) {
        if (typeof window !== 'undefined' && window.innerWidth < 1024) {
          setActiveConversationId(null);
        } else {
          setActiveConversationId(conversations[0]?.id || null);
        }
      }
    }
  }, [activeConversationId, conversations]);

  const activeConversation = conversations.find((c) => c.id === activeConversationId) || null;
  const currentMessages = activeConversationId ? messages[activeConversationId] || [] : [];
  const unreadTotal = conversations
    .filter((c) => c.status !== 'RESOLVED')
    .reduce((acc, curr) => acc + (curr.unreadCount || 0), 0);

  const handleSendMessage = async (content: string, isInternal: boolean) => {
    if (!activeConversationId) return;

    const senderName = currentUser?.name || 'မသူဇာ';
    const senderId = currentUser?.id || 'agent_1';
    const clientMessageId = `m_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    const newMessage: Message = {
      id: clientMessageId,
      clientMessageId,
      conversationId: activeConversationId,
      senderType: 'AGENT',
      senderId,
      senderName,
      type: isInternal ? 'NOTE' : 'TEXT',
      content,
      isInternal,
      createdAt: new Date().toISOString(),
      status: 'sending',
    };

    setMessages((prev) => {
      const next = {
        ...prev,
        [activeConversationId]: [...(prev[activeConversationId] || []), newMessage],
      };
      try { localStorage.setItem(msgStorageKey, JSON.stringify(next)); } catch {}
      return next;
    });

    const nowIso = new Date().toISOString();
    setConversations((prev) => {
      const next = prev.map((c) =>
        c.id === activeConversationId
          ? {
              ...c,
              lastMessageSnippet: content,
              lastMessageAt: nowIso,
              lastAgentMessageAt: nowIso,
              unreadCount: 0,
            }
          : c
      );
      next.sort((a, b) => new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime());
      try { localStorage.setItem(convStorageKey, JSON.stringify(next)); } catch {}
      return next;
    });

    if (!isInternal) {
      if (activeConversation?.channelType === 'TELEGRAM' || activeConversationId.startsWith('conv_tg_')) {
        const chatId = extractTgChatId(activeConversation, activeConversationId);
        authFetch(`${getApiBaseUrl()}/api/v1/webhooks/telegram/send-message`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chatId,
            convId: activeConversationId,
            organizationId: orgId,
            text: content,
            agentName: senderName,
            clientMessageId,
          }),
        })
          .then((r) => r.json())
          .then((resData) => {
            if (resData?.success && (resData?.message || resData?.externalMessageId)) {
              const serverMsg = resData.message;
              const serverMsgId = serverMsg?.id || `msg_agent_${resData.externalMessageId}`;
              setMessages((prev) => {
                const list = prev[activeConversationId] || [];
                const updatedList = list.map((m) =>
                  m.id === clientMessageId || m.clientMessageId === clientMessageId
                    ? { ...(serverMsg || m), id: serverMsgId, clientMessageId, status: 'sent' as const }
                    : m
                );
                const next = { ...prev, [activeConversationId]: updatedList };
                try { localStorage.setItem(msgStorageKey, JSON.stringify(next)); } catch {}
                return next;
              });
            }
          })
          .catch((err) => {
            console.warn('Failed to send Telegram message:', err);
          });
      } else {
        sendOutgoingMessage({
          conversationId: activeConversationId,
          agentId: senderId,
          agentName: senderName,
          content,
          clientMessageId,
        });
      }
    } else {
      // Internal Team Note: persist privately to backend PostgreSQL, never send externally
      const targetConvId = activeConversationId;
      authFetch(`${getApiBaseUrl()}/api/v1/chat/conversations/${encodeURIComponent(targetConvId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content,
          type: 'NOTE',
          isInternal: true,
          agentId: senderId,
          agentName: senderName,
        }),
      })
        .then((r) => r.json())
        .then((resData) => {
          if (resData?.success && resData?.data) {
            setMessages((prev) => {
              const list = prev[targetConvId] || [];
              const updatedList = list.map((m) =>
                m.id === clientMessageId || m.clientMessageId === clientMessageId
                  ? { ...resData.data, clientMessageId, status: 'sent' as const }
                  : m
              );
              const next = { ...prev, [targetConvId]: updatedList };
              try { localStorage.setItem(msgStorageKey, JSON.stringify(next)); } catch {}
              return next;
            });
          }
        })
        .catch(() => {});
    }
  };

  const handleSendMedia = async (file: File, caption: string = '') => {
    if (!activeConversationId) return;
    const convIdToSend = activeConversationId;
    const senderName = currentUser?.name || 'အေးဂျင့်';
    const senderId = currentUser?.id || 'agent_1';
    const clientMessageId = `m_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    const formData = new FormData();
    formData.append('file', file);
    formData.append('organizationId', orgId);
    formData.append('conversationId', convIdToSend);

    const uploadRes = await authFetch(`${getApiBaseUrl()}/api/v1/media/upload`, {
      method: 'POST',
      body: formData,
    });
    const uploadJson = await uploadRes.json();
    if (!uploadRes.ok || !uploadJson?.success || !uploadJson?.media) {
      throw new Error(uploadJson?.error || 'ဖိုင် Upload မအောင်မြင်ပါ');
    }

    const media = uploadJson.media;
    const snippet =
      caption.trim() ||
      (media.messageType === 'IMAGE'
        ? `📷 ${media.filename}`
        : media.messageType === 'AUDIO'
        ? '🎤 [အသံဖိုင် / Voice Message]'
        : media.messageType === 'VIDEO'
        ? `🎬 ${media.filename}`
        : `📎 ${media.filename}`);

    const optimisticMsg: Message = {
      id: clientMessageId,
      clientMessageId,
      conversationId: convIdToSend,
      senderType: 'AGENT',
      senderId,
      senderName,
      type: media.messageType,
      content: snippet,
      mediaUrl: media.url,
      isInternal: false,
      createdAt: new Date().toISOString(),
      status: 'sending',
    };

    setMessages((prev) => {
      const next = {
        ...prev,
        [convIdToSend]: [...(prev[convIdToSend] || []), optimisticMsg],
      };
      try { localStorage.setItem(msgStorageKey, JSON.stringify(next)); } catch {}
      return next;
    });

    const targetConvForMedia = conversations.find((c) => c.id === convIdToSend);
    if (targetConvForMedia?.channelType === 'TELEGRAM' || convIdToSend.startsWith('conv_tg_')) {
      const chatId = extractTgChatId(targetConvForMedia, convIdToSend);
      const sendRes = await authFetch(`${getApiBaseUrl()}/api/v1/webhooks/telegram/send-media`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatId,
          convId: convIdToSend,
          mediaId: media.id,
          caption,
          agentName: senderName,
          clientMessageId,
          organizationId: orgId,
        }),
      });
      const sendJson = await sendRes.json();
      if (!sendRes.ok || !sendJson?.success) {
        throw new Error(sendJson?.error || 'Telegram သို့ ဖိုင်ပေးပို့မှု မအောင်မြင်ပါ');
      }
      if (sendJson.message) {
        setMessages((prev) => {
          const list = prev[convIdToSend] || [];
          const updated = list.map((m) =>
            m.id === clientMessageId || m.clientMessageId === clientMessageId
              ? { ...sendJson.message, status: 'sent' as const }
              : m
          );
          const next = { ...prev, [convIdToSend]: updated };
          try { localStorage.setItem(msgStorageKey, JSON.stringify(next)); } catch {}
          return next;
        });
      }
    } else {
      await authFetch(`${getApiBaseUrl()}/api/v1/chat/conversations/${encodeURIComponent(convIdToSend)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          content: snippet,
          type: media.messageType,
          mediaUrl: media.url,
          agentId: senderId,
          agentName: senderName,
        }),
      });
    }
  };

  const handleAssignToMe = () => {
    if (!activeConversationId) return;
    const agentName = currentUser?.name || 'မသူဇာ';
    const agentId = currentUser?.id || 'agent_1';

    const currentConv = conversations.find((c) => c.id === activeConversationId);
    if (currentConv?.channelType === 'TELEGRAM' || activeConversationId.startsWith('conv_tg_')) {
      const tgChatId = extractTgChatId(currentConv, activeConversationId);
      if (tgChatId) {
        authFetch(`${getApiBaseUrl()}/api/v1/webhooks/telegram/takeover`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chatId: tgChatId, convId: activeConversationId, organizationId: orgId, agentName }),
        }).catch(() => {});
      }
    }

    const nowIso = new Date().toISOString();
    setConversations((prev) => {
      const next = prev.map((c) =>
        c.id === activeConversationId
          ? {
              ...c,
              assignedAgent: { id: agentId, name: agentName },
              handoverStatus: 'TRANSFERRED_TO_AGENT' as HandoverStatus,
              lastAgentMessageAt: nowIso,
              status: 'ACTIVE' as ConversationStatus,
            }
          : c
      );
      next.sort((a, b) => new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime());
      try { localStorage.setItem(convStorageKey, JSON.stringify(next)); } catch {}
      return next;
    });
  };

  const handleResolveConversation = (targetId: string) => {
    if (!targetId) return;
    const targetConv = conversations.find((c) => c.id === targetId);

    readChatIdsRef.current.add(targetId);
    try {
      localStorage.setItem(readStorageKey, JSON.stringify(Array.from(readChatIdsRef.current)));
    } catch {}

    setConversations((prev) => {
      const next = prev.map((c) =>
        c.id === targetId
          ? {
              ...c,
              status: 'RESOLVED' as ConversationStatus,
              handoverStatus: 'BOT_HANDLING' as HandoverStatus,
              unreadCount: 0,
            }
          : c
      );
      next.sort((a, b) => new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime());
      try { localStorage.setItem(convStorageKey, JSON.stringify(next)); } catch {}
      return next;
    });

    if (activeConvIdRef.current === targetId) {
      setActiveConversationId(null);
      activeConvIdRef.current = null;
    }

    if (targetConv?.channelType === 'TELEGRAM' || targetId.startsWith('conv_tg_')) {
      const tgChatId = extractTgChatId(targetConv, targetId);
      authFetch(`${getApiBaseUrl()}/api/v1/webhooks/telegram/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: tgChatId, convId: targetId, organizationId: orgId, markResolved: true }),
      }).catch(() => {});
    } else {
      authFetch(`${getApiBaseUrl()}/api/v1/chat/conversations/${encodeURIComponent(targetId)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }).catch(() => {});
    }

    showToastMessage(
      lang === 'my'
        ? 'ပြီးစီးပြီ စာရင်းထဲသို့ ပြောင်းရွှေ့ပြီးပါပြီ'
        : 'Conversation moved to Resolved'
    );
  };

  const handleReopenConversation = (targetId: string) => {
    if (!targetId) return;
    const targetConv = conversations.find((c) => c.id === targetId);

    setConversations((prev) => {
      const next = prev.map((c) =>
        c.id === targetId
          ? {
              ...c,
              status: 'ACTIVE' as ConversationStatus,
            }
          : c
      );
      next.sort((a, b) => new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime());
      try { localStorage.setItem(convStorageKey, JSON.stringify(next)); } catch {}
      return next;
    });

    if (targetConv?.channelType === 'TELEGRAM' || targetId.startsWith('conv_tg_')) {
      const tgChatId = extractTgChatId(targetConv, targetId);
      authFetch(`${getApiBaseUrl()}/api/v1/webhooks/telegram/reopen`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: tgChatId, convId: targetId, organizationId: orgId }),
      }).catch(() => {});
    } else {
      authFetch(`${getApiBaseUrl()}/api/v1/chat/conversations/${encodeURIComponent(targetId)}/reopen`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }).catch(() => {});
    }

    showToastMessage(
      lang === 'my'
        ? 'All Chat ထဲသို့ ပြန်ထည့်ပြီးပါပြီ'
        : 'Conversation moved back to Inbox'
    );
  };

  const handleDeleteConversation = (targetId: string) => {
    if (!targetId) return;
    const targetConv = conversations.find((c) => c.id === targetId);
    deletedChatsRef.current.set(targetId, Date.now());

    setConversations((prev) => {
      const next = prev.filter((c) => c.id !== targetId);
      try { localStorage.setItem(convStorageKey, JSON.stringify(next)); } catch {}
      return next;
    });

    setMessages((prev) => {
      const next = { ...prev };
      delete next[targetId];
      try { localStorage.setItem(msgStorageKey, JSON.stringify(next)); } catch {}
      return next;
    });

    if (activeConvIdRef.current === targetId) {
      setActiveConversationId(null);
      activeConvIdRef.current = null;
    }

    if (targetConv?.channelType === 'TELEGRAM' || targetId.startsWith('conv_tg_')) {
      const tgChatId = extractTgChatId(targetConv, targetId);
      authFetch(`${getApiBaseUrl()}/api/v1/webhooks/telegram/delete-chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: tgChatId, convId: targetId, organizationId: orgId }),
      }).catch(() => {});
    } else {
      authFetch(`${getApiBaseUrl()}/api/v1/chat/conversations/${encodeURIComponent(targetId)}/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }).catch(() => {});
    }

    showToastMessage(
      lang === 'my' ? 'စကားပြောမှတ်တမ်း ဖျက်ပြီးပါပြီ' : 'Conversation deleted'
    );
  };

  const handleEditMessage = async (messageId: string, newContent: string) => {
    if (!activeConversationId) return;
    const convId = activeConversationId;
    const res = await authFetch(
      `${getApiBaseUrl()}/api/v1/chat/conversations/${encodeURIComponent(convId)}/messages/${encodeURIComponent(messageId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: newContent }),
      }
    );
    const json = await res.json();
    if (!res.ok || !json?.success) {
      throw new Error(json?.error || (lang === 'my' ? 'မက်ဆေ့ခ်ျ ပြင်ဆင်မှု မအောင်မြင်ပါ' : 'Failed to edit message'));
    }

    const updatedMsg = json.data;
    setMessages((prev) => {
      const list = prev[convId] || [];
      const next = {
        ...prev,
        [convId]: list.map((m) => (m.id === messageId ? { ...m, ...updatedMsg } : m)),
      };
      try { localStorage.setItem(msgStorageKey, JSON.stringify(next)); } catch {}
      return next;
    });

    if (json.lastMessageSnippet !== undefined) {
      setConversations((prev) => {
        const next = prev.map((c) =>
          c.id === convId
            ? {
                ...c,
                lastMessageSnippet: json.lastMessageSnippet,
                ...(json.lastMessageAt ? { lastMessageAt: json.lastMessageAt } : {}),
              }
            : c
        );
        try { localStorage.setItem(convStorageKey, JSON.stringify(next)); } catch {}
        return next;
      });
    }

    showToastMessage(
      json.telegramWarning
        ? lang === 'my'
          ? 'App ထဲတွင် ပြင်ဆင်ပြီးပါပြီ (Telegram တွင် ၄၈ နာရီကျော်ပါက ပြင်၍မရပါ)'
          : 'Updated in app (Telegram messages older than 48h cannot be edited remotely)'
        : lang === 'my'
        ? 'မက်ဆေ့ခ်ျ ပြင်ဆင်ပြီးပါပြီ'
        : 'Message updated'
    );
  };

  const handleDeleteMessage = async (messageId: string) => {
    if (!activeConversationId) return;
    const convId = activeConversationId;
    const res = await authFetch(
      `${getApiBaseUrl()}/api/v1/chat/conversations/${encodeURIComponent(convId)}/messages/${encodeURIComponent(messageId)}`,
      { method: 'DELETE' }
    );
    const json = await res.json();
    if (!res.ok || !json?.success) {
      throw new Error(json?.error || (lang === 'my' ? 'မက်ဆေ့ခ်ျ ဖျက်သိမ်းမှု မအောင်မြင်ပါ' : 'Failed to delete message'));
    }

    setMessages((prev) => {
      const list = prev[convId] || [];
      const next = {
        ...prev,
        [convId]: list.filter((m) => m.id !== messageId),
      };
      try { localStorage.setItem(msgStorageKey, JSON.stringify(next)); } catch {}
      return next;
    });

    if (json.lastMessageSnippet !== undefined) {
      setConversations((prev) => {
        const next = prev.map((c) =>
          c.id === convId
            ? {
                ...c,
                lastMessageSnippet: json.lastMessageSnippet,
                ...(json.lastMessageAt ? { lastMessageAt: json.lastMessageAt } : {}),
              }
            : c
        );
        try { localStorage.setItem(convStorageKey, JSON.stringify(next)); } catch {}
        return next;
      });
    }

    showToastMessage(lang === 'my' ? 'မက်ဆေ့ခ်ျ ဖျက်ပြီးပါပြီ' : 'Message deleted');
  };

  const handleForwardMessage = async (messageId: string, targetConversationId: string) => {
    if (!activeConversationId) return;
    const convId = activeConversationId;
    const res = await authFetch(
      `${getApiBaseUrl()}/api/v1/chat/conversations/${encodeURIComponent(convId)}/messages/${encodeURIComponent(messageId)}/forward`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetConversationId }),
      }
    );
    const json = await res.json();
    if (!res.ok || !json?.success) {
      throw new Error(json?.error || (lang === 'my' ? 'မက်ဆေ့ခ်ျ ဆင့်ပို့မှု မအောင်မြင်ပါ' : 'Failed to forward message'));
    }

    const forwardedMsg = json.data;
    if (forwardedMsg) {
      setMessages((prev) => {
        const existing = prev[targetConversationId] || [];
        const exists = existing.some((m) => m.id === forwardedMsg.id);
        const next = {
          ...prev,
          [targetConversationId]: exists ? existing : [...existing, forwardedMsg],
        };
        try { localStorage.setItem(msgStorageKey, JSON.stringify(next)); } catch {}
        return next;
      });
      setConversations((prev) => {
        const next = prev
          .map((c) =>
            c.id === targetConversationId
              ? {
                  ...c,
                  lastMessageSnippet: forwardedMsg.content,
                  lastMessageAt: forwardedMsg.createdAt || new Date().toISOString(),
                }
              : c
          )
          .sort((a, b) => new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime());
        try { localStorage.setItem(convStorageKey, JSON.stringify(next)); } catch {}
        return next;
      });
    }

    const targetConv = conversations.find((c) => c.id === targetConversationId);
    const targetName = targetConv?.customer?.name || (lang === 'my' ? 'စကားဝိုင်း' : 'conversation');
    showToastMessage(lang === 'my' ? `${targetName} ထံ ဆင့်ပို့ပြီးပါပြီ` : `Forwarded to ${targetName}`);
  };

  const handleResolve = () => {
    if (!activeConversationId) return;
    handleResolveConversation(activeConversationId);
  };

  // Simulate Customer Inbound Message from Connected Bot (e.g. Telegram / Messenger)
  const handleSimulateInboundMessage = (channelType: ChannelType = 'TELEGRAM', botName = '@MyBot') => {
    playAlertChime();
    const newConvId = `conv_inbound_${Date.now()}`;
    const newCustId = `cust_${Date.now()}`;
    const newMsgId = `msg_${Date.now()}`;
    const nowIso = new Date().toISOString();
    const cleanBot = botName.startsWith('@') ? botName : `@${botName}`;

    // Random realistic customer inquiries
    const customerVariations = [
      { name: 'ကိုကျော်စွာ (Telegram Customer)', phone: '09791234567', username: '@kyawswar_telegram', text: `မင်္ဂလာပါခင်ဗျာ ${cleanBot} ကနေ ဆက်သွယ်မေးမြန်းတာပါ။ ပစ္စည်း stock အသင့်ရှိပါသေးလားခင်ဗျာ? 👕` },
      { name: 'မသီတာ (Telegram Customer)', phone: '09459876543', username: '@thida_tg', text: `မင်္ဂလာပါရှင် ${cleanBot} ကနေ အကျီ Size M နဲ့ L ဈေးလေး သိချင်လို့ပါရှင့်။ KPay နဲ့ ငွေချေလို့ရပါသလား? 💳` },
      { name: 'ကိုအောင်သူ (Telegram Customer)', phone: '09254321098', username: '@aungthu_mm', text: `မင်္ဂလာပါ ${cleanBot} ရေ၊ ရန်ကုန် မြို့တွင်း အိမ်အရောက်ပို့ Cash On Delivery (COD) ရလားခင်ဗျ? 🚚` },
    ];
    const picked = customerVariations[Math.floor(Math.random() * customerVariations.length)];

    const newConv: Conversation = {
      id: newConvId,
      organizationId: 'org_royal',
      customerId: newCustId,
      channelConnectionId: `chan_${channelType.toLowerCase()}_active`,
      status: 'ACTIVE',
      handoverStatus: 'HUMAN_REQUESTED',
      channelType,
      externalThreadId: `chat_${Date.now().toString().slice(-6)}`,
      unreadCount: 1,
      lastMessageSnippet: picked.text,
      lastMessageAt: nowIso,
      customer: {
        id: newCustId,
        name: picked.name,
        phone: picked.phone,
        address: 'အမှတ် ၄၅၊ သရက်တော ၃ လမ်း၊ စမ်းချောင်းမြို့နယ်',
        city: 'ရန်ကုန်',
        tags: ['New Lead', 'Telegram Inquiry', 'Bot Connected'],
        totalOrders: 1,
        totalSpentMmk: 28000,
        identities: [
          {
            id: `id_${Date.now()}`,
            channelType,
            externalId: `user_${Date.now().toString().slice(-6)}`,
            externalUsername: picked.username,
          },
        ],
      },
      assignedAgent: currentUser?.name ? { id: currentUser.id || 'agent_me', name: currentUser.name } : undefined,
    };

    const newMsgs: Message[] = [
      {
        id: newMsgId,
        conversationId: newConvId,
        senderType: 'CUSTOMER',
        senderName: `${picked.name}`,
        type: 'TEXT',
        content: picked.text,
        isInternal: false,
        createdAt: nowIso,
      },
    ];

    setConversations((prev) => {
      const updated = [newConv, ...prev.filter((c) => c.id !== newConvId)];
      try { localStorage.setItem(convStorageKey, JSON.stringify(updated)); } catch {}
      return updated;
    });

    setMessages((prev) => {
      const updated = {
        ...prev,
        [newConvId]: newMsgs,
      };
      try { localStorage.setItem(msgStorageKey, JSON.stringify(updated)); } catch {}
      return updated;
    });

    setActiveConversationId(newConvId);
    setActiveNav('inbox');
  };

  const handleClearAllChats = async () => {
    try {
      localStorage.removeItem(convStorageKey);
      localStorage.removeItem(msgStorageKey);
    } catch {}
    setConversations([]);
    setMessages({});
    setActiveConversationId(null);
    activeConvIdRef.current = null;
    try {
      await authFetch(`${getApiBaseUrl()}/api/v1/webhooks/telegram/clear-chats`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ organizationId: orgId }),
      });
    } catch {}
  };

  // Merge conversation customers + CRM DB customers
  const mergedCustomersList: Customer[] = (() => {
    const map = new Map<string, Customer>();
    crmCustomers.forEach((c) => {
      if (c?.id) map.set(c.id, c);
    });
    conversations.forEach((conv) => {
      const c = conv.customer;
      if (c?.id && !map.has(c.id)) map.set(c.id, c);
    });
    return Array.from(map.values());
  })();

  // If not authenticated, render Frontend Login View
  if (authLoaded && !isAuthenticated) {
    return (
      <LoginView
        onLoginSuccess={handleLoginSuccess}
        reauthNotice={reauthNotice}
        prefillIdentifier={prefillIdentifier}
      />
    );
  }

  return (
    <div className="flex flex-col lg:flex-row h-full w-full max-w-full overflow-hidden overflow-x-hidden bg-slate-100 font-burmese relative">
      {appUpdateState && (appUpdateState.status === 'downloading' || appUpdateState.status === 'ready' || appUpdateState.status === 'permission_required') && (
        <div className="fixed top-3 left-1/2 -translate-x-1/2 z-[60] w-[94%] max-w-md bg-slate-900 text-white rounded-2xl shadow-2xl border border-blue-500/40 p-3.5 animate-in fade-in duration-150">
          <div className="flex items-start justify-between gap-2.5">
            <div className="flex items-start gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-blue-600/30 border border-blue-400/40 flex items-center justify-center shrink-0 text-blue-300 mt-0.5">
                <Download size={16} />
              </div>
              <div className="min-w-0">
                <div className="text-xs font-bold text-white flex items-center gap-1.5">
                  <span>App Update v{appUpdateState.versionName || '1.1.0'}</span>
                  {appUpdateState.status === 'downloading' && typeof appUpdateState.progress === 'number' && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-600 font-mono">
                      {appUpdateState.progress}%
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-slate-300 mt-0.5 leading-snug">
                  {appUpdateState.message}
                </p>
                <p className="text-[10px] text-emerald-300 mt-1 flex items-center gap-1 font-medium">
                  <ShieldCheck size={11} className="shrink-0" />
                  <span>သင့်အကောင့်နှင့် Data များ လုံးဝ မပျောက်ပါ</span>
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setAppUpdateState(null)}
              className="p-1 text-slate-400 hover:text-white rounded-lg shrink-0"
              title="ပိတ်မည်"
            >
              <X size={15} />
            </button>
          </div>

          {appUpdateState.status === 'downloading' && (
            <div className="mt-2.5 w-full bg-slate-800 rounded-full h-1.5 overflow-hidden">
              <div
                className="bg-blue-500 h-full transition-all duration-200"
                style={{ width: `${Math.max(5, Math.min(100, appUpdateState.progress || 5))}%` }}
              />
            </div>
          )}

          {(appUpdateState.status === 'ready' || appUpdateState.status === 'permission_required') && (
            <div className="mt-2.5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  try {
                    (window as any).AndroidNativeAudio?.installDownloadedUpdate?.();
                  } catch {}
                }}
                className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-xs font-bold shadow-sm transition active:scale-95"
              >
                အခု Update တပ်ဆင်မည်
              </button>
            </div>
          )}
        </div>
      )}
      {statusToast && (
        <div className="fixed bottom-20 left-1/2 -translate-x-1/2 z-50 bg-slate-900/95 text-white px-4 py-2 rounded-full text-xs font-semibold shadow-xl pointer-events-none animate-in fade-in duration-150">
          {statusToast}
        </div>
      )}
      {/* 1. Navigation & Quota Sidebar (Desktop static sidebar, Mobile slide-over drawer) */}
      <Sidebar
        isOpen={isMobileMenuOpen}
        onClose={() => setIsMobileMenuOpen(false)}
        quotaDetails={quotaDetails}
        activeNav={activeNav}
        setActiveNav={(nav) => {
          setActiveNav(nav);
          if (nav === 'inbox') setActiveConversationId(null);
          setIsMobileMenuOpen(false);
        }}
        unreadTotal={unreadTotal}
        lang={lang}
        setLang={setLang}
        currentUser={currentUser || undefined}
        onLogout={handleLogout}
        onOpenProfile={(tab) => {
          setProfileInitialTab(tab || 'info');
          setShowProfileModal(true);
        }}
      />

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 w-full max-w-full flex flex-col h-full overflow-hidden relative">
        {/* Mobile Top Header (Hidden on desktop lg:hidden; also hidden when actively chatting on mobile) */}
        {!(activeNav === 'inbox' && activeConversationId) && (
          <header className="safe-top-mobile pb-3.5 px-4 bg-slate-950/90 backdrop-blur-xl border-b border-slate-800/80 flex items-center justify-between lg:hidden shrink-0 z-30 select-none">
            <div className="flex items-center gap-2.5">
              <button
                onClick={() => setIsMobileMenuOpen(true)}
                className="p-2 -ml-1 text-slate-300 hover:text-white hover:bg-slate-800 rounded-xl transition"
                title="Open Menu"
              >
                <Menu size={20} />
              </button>
              <div className="flex items-center gap-2">
                <ChateChatLogo size="xs" showText={true} />
                <span className="text-[10px] bg-blue-500/15 text-blue-300 border border-blue-500/30 px-1.5 py-0.5 rounded font-mono font-bold">
                  {currentUser?.teamCode || 'SOLO'}
                </span>
              </div>
            </div>

            {/* Quick Language Toggle */}
            <button
              onClick={() => setLang(lang === 'my' ? 'en' : 'my')}
              className="px-2 py-1 bg-slate-800 text-slate-200 rounded-lg text-xs font-bold border border-slate-700 flex items-center gap-1 transition"
            >
              <Globe size={12} className="text-blue-400" />
              <span>{lang === 'my' ? 'MM' : 'EN'}</span>
            </button>
          </header>
        )}

        {/* Dynamic Views Container */}
        <div className="flex-1 min-w-0 w-full max-w-full flex overflow-hidden relative">
          {activeNav === 'inbox' && (
            <div className="flex flex-1 min-w-0 w-full max-w-full h-full overflow-hidden relative">
              {/* 2. Conversation Triage List */}
              <div
                className={`h-full flex-col ${
                  activeConversationId ? 'hidden lg:flex lg:w-80 xl:w-96 shrink-0' : 'flex w-full lg:w-80 xl:w-96 shrink-0'
                }`}
              >
                <ConversationList
                  conversations={conversations}
                  activeId={activeConversationId}
                  onSelect={(id) => {
                    if (
                      typeof window !== 'undefined' &&
                      window.innerWidth < 1024 &&
                      !(window as any).AndroidNativeAudio &&
                      !window.history.state?.chatechatChatOpen
                    ) {
                      try {
                        window.history.pushState({ chatechatChatOpen: true, convId: id }, '');
                      } catch {}
                    }
                    setActiveConversationId(id);
                    activeConvIdRef.current = id;
                    readChatIdsRef.current.add(id);
                    try {
                      localStorage.setItem(readStorageKey, JSON.stringify(Array.from(readChatIdsRef.current)));
                    } catch {}
                    authFetch(`${getApiBaseUrl()}/api/v1/webhooks/telegram/mark-read`, {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ convId: id }),
                    }).catch(() => {});
                    fetchMessagesForConversation(id);
                    setConversations((prev) => {
                      const updated = prev.map((c) => (c.id === id ? { ...c, unreadCount: 0 } : c));
                      try { localStorage.setItem(convStorageKey, JSON.stringify(updated)); } catch {}
                      return updated;
                    });
                  }}
                  activeFilter={activeFilter}
                  setActiveFilter={setActiveFilter}
                  searchQuery={searchQuery}
                  setSearchQuery={setSearchQuery}
                  onSimulateTelegramMessage={() => {
                    let botName = '@MyTelegramBot';
                    try {
                      const rawChan = localStorage.getItem(channelStorageKey);
                      if (rawChan) {
                        const parsed = JSON.parse(rawChan);
                        const tg = parsed.find((c: any) => c.type === 'TELEGRAM' && c.isActive);
                        if (tg?.accountName && tg.accountName !== 'မချိတ်ဆက်ရသေးပါ') {
                          botName = tg.accountName;
                        }
                      }
                    } catch {}
                    handleSimulateInboundMessage('TELEGRAM', botName);
                  }}
                  onClearAllChats={handleClearAllChats}
                  onResolveConversation={handleResolveConversation}
                  onReopenConversation={handleReopenConversation}
                  onDeleteConversation={handleDeleteConversation}
                  actionMenuConvId={actionMenuConvId}
                  setActionMenuConvId={setActionMenuConvId}
                  hasMore={hasMoreConvs}
                  isLoadingMore={isLoadingMoreConvs}
                  onLoadMore={() => {
                    if (convNextCursor) fetchConversations(convNextCursor);
                  }}
                  searchMessageHits={searchMessageHits}
                  isSearching={isSearchingMessages}
                  lang={lang}
                />
              </div>

              {/* 3. Active Chat Window */}
              <div
                className={`h-full flex-1 min-w-0 w-full max-w-full flex-col overflow-hidden ${
                  activeConversationId ? 'flex' : 'hidden lg:flex'
                }`}
              >
                <ChatArea
                  conversation={activeConversation}
                  conversations={conversations}
                  messages={currentMessages}
                  cannedResponses={cannedResponses}
                  onSendMessage={handleSendMessage}
                  onSendMedia={handleSendMedia}
                  onEditMessage={handleEditMessage}
                  onDeleteMessage={handleDeleteMessage}
                  onForwardMessage={handleForwardMessage}
                  onAssignToMe={handleAssignToMe}
                  onResolve={handleResolve}
                  onBack={() => setActiveConversationId(null)}
                  onToggleProfile={() => setShowMobileProfile((p) => !p)}
                  onRegisterOverlayClose={(closer) => {
                    chatOverlayCloseRef.current = closer;
                  }}
                  hasMoreMessages={activeConversationId ? !!msgHasMoreByConv[activeConversationId] : false}
                  isLoadingOlder={isLoadingOlderMsgs}
                  onLoadOlderMessages={() => {
                    if (activeConversationId && msgCursorByConv[activeConversationId]) {
                      fetchMessagesForConversation(activeConversationId, msgCursorByConv[activeConversationId] || undefined);
                    }
                  }}
                  typingAgents={activeConversationId ? typingByConv[activeConversationId] || [] : []}
                  onTypingChange={(isTyping) => {
                    if (activeConversationId) emitTyping(activeConversationId, isTyping);
                  }}
                  onCreateCanned={handleCreateCanned}
                  onDeleteCanned={handleDeleteCanned}
                  lang={lang}
                />
              </div>

              {/* 4. Customer Unified Profile & CRM Info (Desktop Panel: xl and above) */}
              {activeConversation && (
                <div className="hidden xl:flex h-full shrink-0">
                  <CustomerProfile
                    customer={activeConversation.customer}
                    conversation={activeConversation}
                    lang={lang}
                    onUpdateCustomer={(updated) => {
                      const convIdToUpdate = activeConversationId;
                      setConversations((prev) => {
                        const updatedList = prev.map((c) =>
                          c.id === convIdToUpdate
                            ? {
                                ...c,
                                customer: { ...c.customer, ...updated },
                              }
                            : c
                        );
                        try { localStorage.setItem(convStorageKey, JSON.stringify(updatedList)); } catch {}
                        return updatedList;
                      });
                      if (convIdToUpdate) {
                        authFetch(`${getApiBaseUrl()}/api/v1/webhooks/telegram/update-customer`, {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ convId: convIdToUpdate, customer: updated }),
                        }).catch(() => {});
                      }
                    }}
                    onRequestContact={() => {
                      handleSendMessage(
                        'လူကြီးမင်း၏ အော်ဒါအား အမြန်ဆုံး ပို့ဆောင်ပေးနိုင်ရန် ဆက်သွယ်ရမည့် ဖုန်းနံပါတ်နှင့် ပို့ဆောင်ရမည့် လိပ်စာလေး ပြောပြပေးပါခင်ဗျာ။ 🙏',
                        false
                      );
                    }}
                  />
                </div>
              )}

              {/* Mobile / Tablet Slide-Up Drawer for Customer Profile */}
              {activeConversation && showMobileProfile && (
                <div className="fixed inset-0 z-50 xl:hidden flex flex-col justify-end">
                  <div
                    className="fixed inset-0 bg-black/60 backdrop-blur-xs"
                    onClick={() => setShowMobileProfile(false)}
                  />
                  <div className="relative z-10 w-full bg-white rounded-t-3xl max-h-[85vh] flex flex-col shadow-2xl overflow-hidden animate-in slide-in-from-bottom duration-200">
                    <div className="px-5 py-3 border-b border-slate-200 flex justify-between items-center bg-slate-50">
                      <span className="font-bold text-sm text-slate-800">{lang === 'my' ? 'ဝယ်သူ အချက်အလက် (Customer Profile)' : 'Customer Profile'}</span>
                      <button
                        onClick={() => setShowMobileProfile(false)}
                        className="px-2.5 py-1 bg-slate-200 hover:bg-slate-300 rounded-lg text-xs font-bold text-slate-700"
                      >
                        {lang === 'my' ? '✕ ပိတ်မည်' : '✕ Close'}
                      </button>
                    </div>
                    <div className="flex-1 overflow-y-auto">
                      <CustomerProfile
                        customer={activeConversation.customer}
                        conversation={activeConversation}
                        lang={lang}
                        onUpdateCustomer={(updated) => {
                          const convIdToUpdate = activeConversationId;
                          setConversations((prev) => {
                            const updatedList = prev.map((c) =>
                              c.id === convIdToUpdate
                                ? {
                                    ...c,
                                    customer: { ...c.customer, ...updated },
                                  }
                                : c
                            );
                            try { localStorage.setItem(convStorageKey, JSON.stringify(updatedList)); } catch {}
                            return updatedList;
                          });
                          if (convIdToUpdate) {
                            authFetch(`${getApiBaseUrl()}/api/v1/webhooks/telegram/update-customer`, {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ convId: convIdToUpdate, customer: updated }),
                            }).catch(() => {});
                          }
                        }}
                        onRequestContact={() => {
                          handleSendMessage(
                            'လူကြီးမင်း၏ အော်ဒါအား အမြန်ဆုံး ပို့ဆောင်ပေးနိုင်ရန် ဆက်သွယ်ရမည့် ဖုန်းနံပါတ်နှင့် ပို့ဆောင်ရမည့် လိပ်စာလေး ပြောပြပေးပါခင်ဗျာ။ 🙏',
                            false
                          );
                        }}
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 2. Full Customer CRM View */}
          {activeNav === 'customers' && (
            <div className="flex-1 h-full overflow-y-auto pb-16 lg:pb-0">
              <CustomersView
                customers={mergedCustomersList}
                lang={lang}
                organizationId={orgId}
                onCustomerCreated={(newCustomer) => {
                  setCrmCustomers((prev) => [newCustomer, ...prev.filter((c) => c.id !== newCustomer.id)]);
                }}
              />
            </div>
          )}

          {/* 3. Multi-Channel Integration Hub View */}
          {activeNav === 'channels' && (
            <div className="flex-1 h-full overflow-y-auto pb-16 lg:pb-0">
              <ChannelsView
                quotaDetails={quotaDetails}
                lang={lang}
                currentUser={currentUser || undefined}
                onBotConnected={() => {
                  fetchConversations();
                  fetchQuotaDetails();
                  setActiveNav('inbox');
                }}
                onSendTestMessage={(channelType, botName) => {
                  handleSimulateInboundMessage(channelType, botName);
                }}
              />
            </div>
          )}

          {/* 4. Gemini AI Sales Bot Assistant View */}
          {activeNav === 'ai' && (
            <div className="flex-1 h-full overflow-y-auto pb-16 lg:pb-0">
              <AiBotView lang={lang} organizationId={orgId} />
            </div>
          )}

          {/* 4b. Live Analytics & Reports View */}
          {activeNav === 'analytics' && (
            <div className="flex-1 h-full overflow-y-auto pb-16 lg:pb-0 flex">
              <AnalyticsView organizationId={orgId} lang={lang} />
            </div>
          )}

          {/* 5. Settings & Subscription Billing View */}
          {(activeNav === 'settings' || activeNav.startsWith('settings_')) && (
            <div className="flex-1 h-full overflow-y-auto pb-16 lg:pb-0">
              <SettingsView
                lang={lang}
                activeSubTab={
                  activeNav === 'settings_agents'
                    ? 'agents'
                    : activeNav === 'settings_general'
                    ? 'general'
                    : 'subscription'
                }
                currentUser={currentUser || undefined}
              />
            </div>
          )}
        </div>

        {/* Mobile Bottom Navigation Bar (Hidden when actively chatting or on desktop) */}
        {!(activeNav === 'inbox' && activeConversationId) && (
          <nav className="h-16 bg-slate-900 border-t border-slate-800 flex items-center justify-around px-2 lg:hidden shrink-0 z-30 select-none">
            <button
              onClick={() => {
                setActiveNav('inbox');
                setActiveConversationId(null);
              }}
              className={`flex flex-col items-center justify-center flex-1 py-1 relative ${
                activeNav === 'inbox' ? 'text-blue-400 font-bold' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <div className="relative">
                <MessageSquare size={19} />
                {unreadTotal > 0 && (
                  <span className="absolute -top-1 -right-2 px-1.5 py-0.2 bg-blue-500 text-white rounded-full text-[9px] font-bold">
                    {unreadTotal}
                  </span>
                )}
              </div>
              <span className="text-[10px] mt-1">{lang === 'my' ? 'မက်ဆေ့ခ်ျ' : 'Inbox'}</span>
            </button>

            <button
              onClick={() => setActiveNav('customers')}
              className={`flex flex-col items-center justify-center flex-1 py-1 ${
                activeNav === 'customers' ? 'text-blue-400 font-bold' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Users size={19} />
              <span className="text-[10px] mt-1">{lang === 'my' ? 'ဝယ်သူများ' : 'CRM'}</span>
            </button>

            <button
              onClick={() => setActiveNav('channels')}
              className={`flex flex-col items-center justify-center flex-1 py-1 ${
                activeNav === 'channels' ? 'text-blue-400 font-bold' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Layers size={19} />
              <span className="text-[10px] mt-1">{lang === 'my' ? 'ချန်နယ်' : 'Channels'}</span>
            </button>

            <button
              onClick={() => setActiveNav('ai')}
              className={`flex flex-col items-center justify-center flex-1 py-1 ${
                activeNav === 'ai' ? 'text-blue-400 font-bold' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Bot size={19} />
              <span className="text-[10px] mt-1">{lang === 'my' ? 'AI စက်' : 'AI Bot'}</span>
            </button>

            <button
              onClick={() => setActiveNav('settings')}
              className={`flex flex-col items-center justify-center flex-1 py-1 ${
                activeNav === 'settings' || activeNav.startsWith('settings_') ? 'text-blue-400 font-bold' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <SettingsIcon size={19} />
              <span className="text-[10px] mt-1">{lang === 'my' ? 'ဆက်တင်' : 'Settings'}</span>
            </button>
          </nav>
        )}
      </div>

      {/* User Profile & Password Change Modal */}
      <ProfileModal
        isOpen={showProfileModal}
        onClose={() => setShowProfileModal(false)}
        currentUser={currentUser}
        onUpdateUser={(updated) => setCurrentUser(updated)}
        initialTab={profileInitialTab}
        lang={lang}
      />
    </div>
  );
}
