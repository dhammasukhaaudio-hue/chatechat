import React, { useState, useEffect, useRef } from 'react';
import { Conversation, Message, CannedResponse } from '../types';
import { ChannelBadge } from './ChannelBadge';
import { CannedResponseDrawer } from './CannedResponseDrawer';
import {
  Send,
  Lock,
  Zap,
  CheckCheck,
  Bot,
  UserCheck,
  FileCheck,
  Paperclip,
  ArrowLeft,
  Info,
  Copy,
  Check,
  Mic,
  Square,
  Trash2,
  X,
  FileText,
  Download,
  ZoomIn,
  ChevronUp,
  Loader2,
  Pencil,
  Forward,
  MoreHorizontal,
  Search,
} from 'lucide-react';
import { ChateChatLogo } from './ChateChatLogo';
import { appendMediaToken } from '../lib/auth-fetch';

interface ChatAreaProps {
  conversation: Conversation | null;
  conversations?: Conversation[];
  messages: Message[];
  cannedResponses: CannedResponse[];
  onSendMessage: (content: string, isInternal: boolean) => void;
  onSendMedia?: (file: File, caption?: string) => Promise<void>;
  onEditMessage?: (messageId: string, newContent: string) => Promise<void>;
  onDeleteMessage?: (messageId: string) => Promise<void>;
  onForwardMessage?: (messageId: string, targetConversationId: string) => Promise<void>;
  onAssignToMe: () => void;
  onResolve: () => void;
  onBack?: () => void;
  onToggleProfile?: () => void;
  onRegisterOverlayClose?: (closer: (() => boolean) | null) => void;
  hasMoreMessages?: boolean;
  isLoadingOlder?: boolean;
  onLoadOlderMessages?: () => void;
  typingAgents?: string[];
  onTypingChange?: (isTyping: boolean) => void;
  onCreateCanned?: (item: { shortcut: string; title: string; content: string }) => Promise<void>;
  onDeleteCanned?: (id: string) => Promise<void>;
  lang?: 'my' | 'en';
}

const renderFormattedContent = (content: any, isCustomer: boolean, isBot: boolean) => {
  if (!content) return null;
  const str = typeof content === 'string' ? content : String(content);

  const parts = str.split(/(<b>[\s\S]*?<\/b>|<strong>[\s\S]*?<\/strong>|https?:\/\/[^\s]+)/g);

  return parts.map((part, idx) => {
    if (!part) return null;

    const boldMatch = part.match(/^<(?:b|strong)>([\s\S]*?)<\/(?:b|strong)>$/);
    if (boldMatch) {
      return (
        <strong key={idx} className="font-bold">
          {boldMatch[1]}
        </strong>
      );
    }

    if (/^https?:\/\/[^\s]+$/.test(part)) {
      return (
        <a
          key={idx}
          href={part}
          target="_blank"
          rel="noopener noreferrer"
          className={`underline underline-offset-2 break-all ${
            isCustomer
              ? 'text-blue-600 hover:text-blue-800'
              : isBot
              ? 'text-blue-700 hover:text-blue-900 font-medium'
              : 'text-white underline hover:text-blue-100 font-medium'
          }`}
        >
          {part}
        </a>
      );
    }

    const cleanText = part.replace(/<\/?[^>]+(>|$)/g, '');
    return <span key={idx}>{cleanText}</span>;
  });
};

export const ChatArea: React.FC<ChatAreaProps> = ({
  conversation,
  conversations = [],
  messages,
  cannedResponses,
  onSendMessage,
  onSendMedia,
  onEditMessage,
  onDeleteMessage,
  onForwardMessage,
  onAssignToMe,
  onResolve,
  onBack,
  onToggleProfile,
  onRegisterOverlayClose,
  hasMoreMessages,
  isLoadingOlder,
  onLoadOlderMessages,
  typingAgents = [],
  onTypingChange,
  onCreateCanned,
  onDeleteCanned,
  lang = 'my',
}) => {
  const isMy = lang !== 'en';
  const [inputText, setInputText] = useState('');
  const [isInternalNote, setIsInternalNote] = useState(false);
  const [showCannedDrawer, setShowCannedDrawer] = useState(false);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [showCopyToast, setShowCopyToast] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [pendingPreviewUrl, setPendingPreviewUrl] = useState<string | null>(null);
  const [isUploadingMedia, setIsUploadingMedia] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const typingIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTypingEmitRef = useRef<number>(0);

  // Message Long-Press / Context Menu, Edit, Forward & Delete States
  const [actionMenuMsg, setActionMenuMsg] = useState<Message | null>(null);
  const [confirmDeleteMsg, setConfirmDeleteMsg] = useState(false);
  const [isDeletingMsg, setIsDeletingMsg] = useState(false);
  const [actionMenuError, setActionMenuError] = useState<string | null>(null);
  const [editingMsg, setEditingMsg] = useState<Message | null>(null);
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const [forwardMsg, setForwardMsg] = useState<Message | null>(null);
  const [forwardSearch, setForwardSearch] = useState('');
  const [forwardingConvId, setForwardingConvId] = useState<string | null>(null);
  const [forwardError, setForwardError] = useState<string | null>(null);

  const msgLongPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const msgTouchStartRef = useRef<{ x: number; y: number } | null>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  // Voice Recorder States
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<BlobPart[]>([]);
  const recordingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const cancelRecordingRef = useRef(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const prevConvIdRef = useRef<string | null>(null);
  const prevMsgCountRef = useRef<number>(0);

  const scrollToBottom = (behavior: ScrollBehavior = 'smooth') => {
    messagesEndRef.current?.scrollIntoView({ behavior });
  };

  useEffect(() => {
    const convChanged = prevConvIdRef.current !== (conversation?.id || null);
    prevConvIdRef.current = conversation?.id || null;
    if (convChanged) {
      prevMsgCountRef.current = messages.length;
      setPendingFile(null);
      setMediaError(null);
      setActionMenuMsg(null);
      setConfirmDeleteMsg(false);
      setActionMenuError(null);
      setEditingMsg(null);
      setForwardMsg(null);
      setForwardSearch('');
      setForwardError(null);
      scrollToBottom('auto');
    } else if (!isLoadingOlder && messages.length > prevMsgCountRef.current) {
      prevMsgCountRef.current = messages.length;
      scrollToBottom('smooth');
    } else {
      prevMsgCountRef.current = messages.length;
    }
  }, [conversation?.id, messages.length]);

  useEffect(() => {
    if (!onRegisterOverlayClose) return;
    onRegisterOverlayClose(() => {
      if (forwardMsg) {
        setForwardMsg(null);
        setForwardError(null);
        return true;
      }
      if (actionMenuMsg) {
        setActionMenuMsg(null);
        setConfirmDeleteMsg(false);
        setActionMenuError(null);
        return true;
      }
      if (lightboxUrl) {
        setLightboxUrl(null);
        return true;
      }
      if (editingMsg) {
        setEditingMsg(null);
        setInputText('');
        return true;
      }
      return false;
    });
    return () => onRegisterOverlayClose(null);
  }, [onRegisterOverlayClose, forwardMsg, actionMenuMsg, lightboxUrl, editingMsg]);

  const triggerHapticFeedback = () => {
    try {
      if (typeof window !== 'undefined' && (window as any).AndroidNativeAudio?.vibrate) {
        (window as any).AndroidNativeAudio.vibrate(30);
      } else if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        navigator.vibrate(30);
      }
    } catch {}
  };

  const openMessageMenu = (msg: Message) => {
    if (msg.senderType === 'SYSTEM') return;
    triggerHapticFeedback();
    setConfirmDeleteMsg(false);
    setActionMenuError(null);
    setActionMenuMsg(msg);
  };

  const startMsgLongPress = (msg: Message, clientX: number, clientY: number) => {
    if (msg.senderType === 'SYSTEM') return;
    if (msgLongPressTimerRef.current) clearTimeout(msgLongPressTimerRef.current);
    msgTouchStartRef.current = { x: clientX, y: clientY };
    msgLongPressTimerRef.current = setTimeout(() => {
      msgLongPressTimerRef.current = null;
      openMessageMenu(msg);
    }, 450);
  };

  const moveMsgLongPress = (clientX: number, clientY: number) => {
    if (!msgTouchStartRef.current || !msgLongPressTimerRef.current) return;
    const dx = clientX - msgTouchStartRef.current.x;
    const dy = clientY - msgTouchStartRef.current.y;
    if (Math.hypot(dx, dy) > 10) {
      clearTimeout(msgLongPressTimerRef.current);
      msgLongPressTimerRef.current = null;
    }
  };

  const cancelMsgLongPress = () => {
    if (msgLongPressTimerRef.current) {
      clearTimeout(msgLongPressTimerRef.current);
      msgLongPressTimerRef.current = null;
    }
    msgTouchStartRef.current = null;
  };

  const stripHtmlForPlain = (rawContent: string) =>
    (typeof rawContent === 'string' ? rawContent : String(rawContent || '')).replace(/<\/?[^>]+(>|$)/g, '');

  const startEditMessage = (msg: Message) => {
    setActionMenuMsg(null);
    setConfirmDeleteMsg(false);
    setActionMenuError(null);
    setPendingFile(null);
    setIsInternalNote(!!msg.isInternal);
    setEditingMsg(msg);
    setInputText(stripHtmlForPlain(msg.content || ''));
    setTimeout(() => composerRef.current?.focus(), 60);
  };

  const cancelEditMode = () => {
    setEditingMsg(null);
    setInputText('');
    setIsInternalNote(false);
  };

  const handleConfirmDeleteMessage = async () => {
    if (!actionMenuMsg || !onDeleteMessage || isDeletingMsg) return;
    setIsDeletingMsg(true);
    setActionMenuError(null);
    try {
      await onDeleteMessage(actionMenuMsg.id);
      if (editingMsg?.id === actionMenuMsg.id) {
        cancelEditMode();
      }
      setActionMenuMsg(null);
      setConfirmDeleteMsg(false);
    } catch (err: any) {
      setActionMenuError(
        err?.message || (isMy ? 'မက်ဆေ့ခ်ျ ဖျက်သိမ်းမှု မအောင်မြင်ပါ' : 'Failed to delete message')
      );
    } finally {
      setIsDeletingMsg(false);
    }
  };

  const handleOpenForwardPicker = (msg: Message) => {
    setActionMenuMsg(null);
    setConfirmDeleteMsg(false);
    setActionMenuError(null);
    setForwardSearch('');
    setForwardError(null);
    setForwardMsg(msg);
  };

  const handleForwardToConv = async (targetConvId: string) => {
    if (!forwardMsg || !onForwardMessage || forwardingConvId) return;
    setForwardingConvId(targetConvId);
    setForwardError(null);
    try {
      await onForwardMessage(forwardMsg.id, targetConvId);
      setForwardMsg(null);
      setForwardSearch('');
    } catch (err: any) {
      setForwardError(
        err?.message || (isMy ? 'မက်ဆေ့ခ်ျ ဆင့်ပို့မှု မအောင်မြင်ပါ' : 'Failed to forward message')
      );
    } finally {
      setForwardingConvId(null);
    }
  };

  useEffect(() => {
    if (!pendingFile) {
      setPendingPreviewUrl(null);
      return;
    }
    if (pendingFile.type.startsWith('image/')) {
      const objUrl = URL.createObjectURL(pendingFile);
      setPendingPreviewUrl(objUrl);
      return () => URL.revokeObjectURL(objUrl);
    }
    setPendingPreviewUrl(null);
  }, [pendingFile]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (msgLongPressTimerRef.current) clearTimeout(msgLongPressTimerRef.current);
      if (recordingTimerRef.current) clearInterval(recordingTimerRef.current);
      try {
        if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
          cancelRecordingRef.current = true;
          mediaRecorderRef.current.stop();
        }
      } catch {}
    };
  }, []);

  const handleCopyText = async (msgId: string, rawContent: string) => {
    const plainText = (typeof rawContent === 'string' ? rawContent : String(rawContent || ''))
      .replace(/<\/?[^>]+(>|$)/g, '');
    if (!plainText) return;

    let copied = false;

    try {
      if (typeof window !== 'undefined' && (window as any).AndroidNativeAudio?.copyToClipboard) {
        copied = !!(window as any).AndroidNativeAudio.copyToClipboard(plainText);
      }
    } catch {}

    if (!copied && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(plainText);
        copied = true;
      } catch {}
    }

    if (!copied && typeof document !== 'undefined') {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = plainText;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.top = '-9999px';
        textarea.style.left = '-9999px';
        document.body.appendChild(textarea);
        textarea.focus();
        textarea.select();
        copied = document.execCommand('copy');
        document.body.removeChild(textarea);
      } catch {}
    }

    if (copied) {
      try {
        if (typeof window !== 'undefined' && (window as any).AndroidNativeAudio?.vibrate) {
          (window as any).AndroidNativeAudio.vibrate(30);
        } else if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
          navigator.vibrate(30);
        }
      } catch {}

      setCopiedMsgId(msgId);
      setShowCopyToast(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedMsgId(null);
        setShowCopyToast(false);
      }, 2000);
    }
  };

  const handleFileSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      if (file.size > 15 * 1024 * 1024) {
        setMediaError(isMy ? 'ဖိုင်အရွယ်အစား 15MB ထက် မကျော်ရပါ' : 'File size must not exceed 15MB');
      } else {
        setMediaError(null);
        setPendingFile(file);
      }
    }
    if (e.target) e.target.value = '';
  };

  const handleSendPendingMedia = async () => {
    if (!pendingFile || !onSendMedia || isUploadingMedia) return;
    setIsUploadingMedia(true);
    setMediaError(null);
    try {
      await onSendMedia(pendingFile, inputText.trim());
      setPendingFile(null);
      setInputText('');
    } catch (err: any) {
      setMediaError(err?.message || (isMy ? 'ဖိုင်ပေးပို့မှု မအောင်မြင်ပါ' : 'Failed to send file'));
    } finally {
      setIsUploadingMedia(false);
    }
  };

  const startVoiceRecording = async () => {
    setMediaError(null);
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setMediaError(
        isMy
          ? 'ဤ Browser/Device တွင် အသံသွင်းခြင်း မပံ့ပိုးပါ'
          : 'Voice recording is not supported on this browser/device'
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const preferredMimes = ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
      const chosenMime =
        typeof MediaRecorder !== 'undefined'
          ? preferredMimes.find((m) => MediaRecorder.isTypeSupported?.(m)) || ''
          : '';

      const recorder = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
      audioChunksRef.current = [];
      cancelRecordingRef.current = false;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          audioChunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        if (recordingTimerRef.current) {
          clearInterval(recordingTimerRef.current);
          recordingTimerRef.current = null;
        }
        setIsRecording(false);
        setRecordingSeconds(0);

        if (cancelRecordingRef.current || audioChunksRef.current.length === 0) {
          audioChunksRef.current = [];
          return;
        }

        const actualMime = recorder.mimeType || chosenMime || 'audio/webm';
        const ext = actualMime.includes('ogg') ? 'ogg' : actualMime.includes('mp4') ? 'm4a' : 'webm';
        const blob = new Blob(audioChunksRef.current, { type: actualMime });
        audioChunksRef.current = [];

        if (blob.size < 300) return;

        const voiceFile = new File([blob], `voice_${Date.now()}.${ext}`, { type: actualMime });
        if (onSendMedia) {
          setIsUploadingMedia(true);
          try {
            await onSendMedia(voiceFile, '');
          } catch (err: any) {
            setMediaError(err?.message || (isMy ? 'အသံဖိုင် ပေးပို့၍မရပါ' : 'Failed to send voice message'));
          } finally {
            setIsUploadingMedia(false);
          }
        }
      };

      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsRecording(true);
      setRecordingSeconds(0);
      recordingTimerRef.current = setInterval(() => {
        setRecordingSeconds((s) => s + 1);
      }, 1000);
    } catch {
      setMediaError(
        isMy
          ? 'မိုက်ခရိုဖုန်း ခွင့်ပြုချက် (Mic Permission) ပေးရန် လိုအပ်ပါသည်'
          : 'Microphone permission is required'
      );
    }
  };

  const stopVoiceRecording = (cancel: boolean) => {
    cancelRecordingRef.current = cancel;
    try {
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      }
    } catch {}
  };

  const formatDuration = (secs: number) => {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${m}:${s.toString().padStart(2, '0')}`;
  };

  if (!conversation) {
    return (
      <div className="flex-1 bg-slate-50/70 flex flex-col items-center justify-center p-8 text-center text-slate-400 relative">
        {onBack && (
          <button
            onClick={onBack}
            className="absolute top-4 left-4 p-2 text-slate-700 hover:text-slate-900 bg-white/80 backdrop-blur-xs shadow-xs rounded-xl lg:hidden flex items-center gap-1.5 text-xs font-bold border border-slate-200"
          >
            <ArrowLeft size={16} />
            <span>{isMy ? 'မက်ဆေ့ခ်ျများ' : 'Messages'}</span>
          </button>
        )}
        <div className="mb-4">
          <ChateChatLogo size="xl" showText={false} />
        </div>
        <h3 className="text-sm font-semibold text-slate-700">
          {isMy ? 'စကားဝိုင်းတစ်ခု ရွေးချယ်ပါ' : 'Select a conversation'}
        </h3>
      </div>
    );
  }

  const triggerTypingUpdate = (nextVal: string) => {
    setInputText(nextVal);
    if (nextVal.startsWith('/') && !isInternalNote) {
      setShowCannedDrawer(true);
    } else if (showCannedDrawer && nextVal === '') {
      setShowCannedDrawer(false);
    }

    if (!onTypingChange || isInternalNote) return;

    if (typingIdleTimerRef.current) clearTimeout(typingIdleTimerRef.current);

    if (nextVal.trim().length > 0) {
      const now = Date.now();
      if (now - lastTypingEmitRef.current > 2000) {
        lastTypingEmitRef.current = now;
        onTypingChange(true);
      }
      typingIdleTimerRef.current = setTimeout(() => {
        onTypingChange(false);
      }, 2500);
    } else {
      onTypingChange(false);
    }
  };

  const handleSend = async () => {
    if (typingIdleTimerRef.current) clearTimeout(typingIdleTimerRef.current);
    onTypingChange?.(false);

    if (editingMsg) {
      const trimmed = inputText.trim();
      if (!trimmed || !onEditMessage || isSavingEdit) return;
      setIsSavingEdit(true);
      setMediaError(null);
      try {
        await onEditMessage(editingMsg.id, trimmed);
        setEditingMsg(null);
        setInputText('');
        setIsInternalNote(false);
      } catch (err: any) {
        setMediaError(err?.message || (isMy ? 'မက်ဆေ့ခ်ျ ပြင်ဆင်မှု မအောင်မြင်ပါ' : 'Failed to edit message'));
      } finally {
        setIsSavingEdit(false);
      }
      return;
    }

    if (pendingFile) {
      handleSendPendingMedia();
      return;
    }
    if (!inputText.trim()) return;
    onSendMessage(inputText.trim(), isInternalNote);
    setInputText('');
    setIsInternalNote(false);
    setShowCannedDrawer(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape' && editingMsg) {
      e.preventDefault();
      cancelEditMode();
      return;
    }
    if (e.key === '/' && inputText === '' && !editingMsg) {
      setShowCannedDrawer(true);
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const isBotHandling = conversation.handoverStatus === 'BOT_HANDLING';

  return (
    <div className="flex-1 min-w-0 w-full max-w-full bg-white flex flex-col h-full overflow-hidden relative">
      {showCopyToast && (
        <div className="fixed bottom-24 left-1/2 -translate-x-1/2 z-50 bg-slate-900/95 text-white px-3.5 py-1.5 rounded-full text-xs font-medium shadow-lg flex items-center gap-1.5 pointer-events-none animate-in fade-in duration-150">
          <Check size={14} className="text-emerald-400" />
          <span>{isMy ? 'စာသား ကူးယူပြီးပါပြီ' : 'Text copied'}</span>
        </div>
      )}

      {/* Fullscreen Image Lightbox */}
      {lightboxUrl && (
        <div
          className="fixed inset-0 z-[70] bg-black/90 backdrop-blur-sm flex flex-col items-center justify-center p-4"
          onClick={() => setLightboxUrl(null)}
        >
          <div className="w-full max-w-3xl flex items-center justify-end gap-2 mb-3">
            <a
              href={lightboxUrl}
              target="_blank"
              rel="noopener noreferrer"
              download
              onClick={(e) => e.stopPropagation()}
              className="px-3 py-1.5 bg-white/15 hover:bg-white/25 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5"
            >
              <Download size={14} />
              <span>Download</span>
            </a>
            <button
              type="button"
              onClick={() => setLightboxUrl(null)}
              className="p-2 bg-white/15 hover:bg-white/25 text-white rounded-xl"
            >
              <X size={18} />
            </button>
          </div>
          <img
            src={lightboxUrl}
            alt="Full Preview"
            onClick={(e) => e.stopPropagation()}
            className="max-h-[82vh] max-w-full rounded-xl object-contain shadow-2xl"
          />
        </div>
      )}

      {/* Chat Area Header */}
      <header className="safe-top-mobile pb-2 sm:pb-3 border-b border-slate-200 px-2 sm:px-4 lg:px-6 flex items-center justify-between bg-white z-10 shrink-0 lg:h-16 lg:pt-0 lg:pb-0 w-full max-w-full overflow-hidden">
        <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0 flex-1 mr-1 sm:mr-2 overflow-hidden">
          {onBack && (
            <button
              onClick={onBack}
              className="p-1 -ml-1 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-lg lg:hidden transition shrink-0"
              title={isMy ? 'စာရင်းသို့ ပြန်သွားမည်' : 'Back to Inbox'}
            >
              <ArrowLeft size={18} />
            </button>
          )}

          <div className="relative shrink-0">
            <div className="w-7 h-7 sm:w-10 sm:h-10 rounded-full bg-blue-100 text-blue-700 flex items-center justify-center font-bold text-xs sm:text-sm">
              {conversation.customer?.name ? conversation.customer.name.slice(0, 2).toUpperCase() : 'CU'}
            </div>
          </div>
          <div className="min-w-0 flex-1 truncate">
            <div className="flex items-center gap-1 sm:gap-1.5 truncate">
              <h2 className="text-xs sm:text-sm font-bold text-slate-900 leading-tight truncate">
                {conversation.customer?.name || (isMy ? 'ဧည့်သည်ဝယ်သူ' : 'Guest Customer')}
              </h2>
              <div className="shrink-0">
                <ChannelBadge channel={conversation.channelType} showLabel={false} />
              </div>
            </div>
            <p className="text-[10px] sm:text-xs text-slate-500 mt-0.5 truncate">
              {conversation.customer?.phone || (isMy ? 'ဖုန်းနံပါတ် မဖြည့်ရသေးပါ' : 'No phone number')}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
          {onToggleProfile && (
            <button
              onClick={onToggleProfile}
              className="p-1 sm:p-1.5 text-slate-500 hover:text-blue-600 hover:bg-blue-50 rounded-lg xl:hidden transition shrink-0"
              title={isMy ? 'ဝယ်သူမှတ်တမ်း (CRM Profile)' : 'Customer Profile'}
            >
              <Info size={16} />
            </button>
          )}

          {isBotHandling ? (
            <button
              onClick={onAssignToMe}
              className="px-2 sm:px-3 py-1 sm:py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-[11px] sm:text-xs font-semibold flex items-center gap-1 shadow-xs transition-colors shrink-0"
            >
              <UserCheck size={13} />
              <span>{isMy ? 'လက်ခံမည်' : 'Take Over'}</span>
            </button>
          ) : (
            <span className="inline-flex items-center gap-1 px-1.5 sm:px-2 py-1 rounded-md text-[11px] sm:text-xs font-medium bg-emerald-50 text-emerald-700 border border-emerald-200 truncate shrink-0">
              <UserCheck size={13} className="shrink-0" />
              <span className="truncate max-w-[55px] sm:max-w-none">
                {conversation.assignedAgent?.name || (isMy ? 'အေးဂျင့်' : 'Agent')}
              </span>
            </span>
          )}

          <button
            onClick={onResolve}
            className="px-2 sm:px-3 py-1 sm:py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-[11px] sm:text-xs font-semibold flex items-center gap-1 transition-colors shrink-0"
          >
            <FileCheck size={13} />
            <span>{isMy ? 'ပြီးစီး' : 'Resolve'}</span>
          </button>
        </div>
      </header>

      {/* Message Stream */}
      <div className="flex-1 overflow-y-auto overflow-x-hidden p-2.5 sm:p-4 md:p-6 space-y-3 bg-slate-50/50 w-full max-w-full">
        {hasMoreMessages && onLoadOlderMessages && (
          <div className="text-center pb-2">
            <button
              type="button"
              onClick={onLoadOlderMessages}
              disabled={isLoadingOlder}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white border border-slate-200 hover:bg-slate-100 text-slate-600 text-xs font-semibold shadow-2xs disabled:opacity-50"
            >
              {isLoadingOlder ? <Loader2 size={13} className="animate-spin" /> : <ChevronUp size={13} />}
              <span>
                {isLoadingOlder
                  ? isMy
                    ? 'ဖတ်နေသည်...'
                    : 'Loading...'
                  : isMy
                  ? 'စာဟောင်းများ ထပ်ဖတ်မည်'
                  : 'Load Older Messages'}
              </span>
            </button>
          </div>
        )}

        {messages.length === 0 ? (
          <div className="text-center text-slate-400 text-sm py-12">
            {isMy ? 'မက်ဆေ့ခ်ျမှတ်တမ်း မရှိသေးပါ' : 'No messages yet'}
          </div>
        ) : (
          messages.map((msg) => {
            const isCustomer = msg.senderType === 'CUSTOMER';
            const isBot = msg.senderType === 'BOT';
            const isSystem = msg.senderType === 'SYSTEM';
            const isInternal = msg.isInternal;
            const isCopied = copiedMsgId === msg.id;
            const resolvedMediaUrl = appendMediaToken(msg.mediaUrl);

            if (isSystem) {
              return (
                <div key={msg.id} className="mx-auto my-2 text-center select-none max-w-[90%]">
                  <div className="inline-flex items-center gap-1.5 bg-slate-100 border border-slate-200/80 rounded-full px-3 py-1 text-[11px] text-slate-600 shadow-2xs font-medium">
                    <span>{msg.content}</span>
                  </div>
                </div>
              );
            }

            const isSelectedForAction = actionMenuMsg?.id === msg.id;
            const isEdited = !!(msg.editedAt || msg.metadata?.editedAt);

            if (isInternal) {
              return (
                <div key={msg.id} className="mx-auto max-w-lg my-2 w-full">
                  <div
                    onTouchStart={(e) => {
                      const touch = e.touches[0];
                      if (touch) startMsgLongPress(msg, touch.clientX, touch.clientY);
                    }}
                    onTouchMove={(e) => {
                      const touch = e.touches[0];
                      if (touch) moveMsgLongPress(touch.clientX, touch.clientY);
                    }}
                    onTouchEnd={cancelMsgLongPress}
                    onTouchCancel={cancelMsgLongPress}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      openMessageMenu(msg);
                    }}
                    className={`bg-amber-50 border rounded-lg p-2.5 sm:p-3 text-xs text-amber-900 shadow-xs flex items-start gap-2 msg-bubble-touch transition ${
                      isSelectedForAction ? 'border-blue-500 ring-2 ring-blue-400/60' : 'border-amber-200'
                    }`}
                  >
                    <Lock size={13} className="text-amber-600 mt-0.5 flex-shrink-0" />
                    <div className="flex-1 min-w-0">
                      <div className="font-bold flex items-center justify-between gap-1.5 mb-1">
                        <div className="flex items-center gap-1.5">
                          <span>{isMy ? 'အတွင်းမှတ်ချက်' : 'Internal Note'}</span>
                          <span className="text-[10px] text-amber-700 font-normal">• {msg.senderName}</span>
                          {isEdited && (
                            <span className="text-[10px] text-amber-600 font-normal">
                              {isMy ? '(ပြင်ဆင်ပြီး)' : '(edited)'}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1">
                          {msg.content && (
                            <button
                              type="button"
                              onClick={() => handleCopyText(msg.id, msg.content)}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-medium text-amber-700 hover:bg-amber-100 transition"
                              title={isMy ? 'ကူးယူမည်' : 'Copy'}
                            >
                              {isCopied ? <Check size={11} className="text-emerald-600" /> : <Copy size={11} />}
                              <span>{isCopied ? (isMy ? 'ကူးယူပြီး' : 'Copied') : isMy ? 'ကူးယူ' : 'Copy'}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => openMessageMenu(msg)}
                            className="p-0.5 rounded text-amber-700 hover:bg-amber-100 transition"
                            title={isMy ? 'ရွေးချယ်စရာများ' : 'Actions'}
                          >
                            <MoreHorizontal size={13} />
                          </button>
                        </div>
                      </div>
                      <p className="leading-relaxed [overflow-wrap:anywhere] break-words select-text cursor-text selectable-text msg-bubble-touch">
                        {msg.content}
                      </p>
                    </div>
                  </div>
                </div>
              );
            }

            return (
              <div
                key={msg.id}
                className={`flex flex-col max-w-[84%] sm:max-w-[78%] md:max-w-[70%] ${
                  isCustomer ? 'self-start items-start' : 'self-end items-end ml-auto'
                }`}
              >
                <div className="flex items-center gap-1.5 mb-1 text-[10px] sm:text-[11px] text-slate-400 font-medium">
                  {isBot && (
                    <span className="inline-flex items-center gap-0.5 text-[10px] font-bold bg-blue-100 text-blue-700 px-1 rounded">
                      <Bot size={10} /> AI
                    </span>
                  )}
                  <span>{msg.senderName}</span>
                  <span>•</span>
                  <span suppressHydrationWarning>
                    {new Date(msg.createdAt).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                  {isEdited && (
                    <span className="text-[10px] italic text-slate-400">
                      {isMy ? '(ပြင်ဆင်ပြီး)' : '(edited)'}
                    </span>
                  )}
                </div>

                <div
                  onTouchStart={(e) => {
                    const touch = e.touches[0];
                    if (touch) startMsgLongPress(msg, touch.clientX, touch.clientY);
                  }}
                  onTouchMove={(e) => {
                    const touch = e.touches[0];
                    if (touch) moveMsgLongPress(touch.clientX, touch.clientY);
                  }}
                  onTouchEnd={cancelMsgLongPress}
                  onTouchCancel={cancelMsgLongPress}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    openMessageMenu(msg);
                  }}
                  className={`p-2.5 sm:p-3.5 rounded-2xl text-xs sm:text-sm leading-relaxed shadow-xs [overflow-wrap:anywhere] break-words whitespace-pre-wrap select-text cursor-text selectable-text msg-bubble-touch transition ${
                    isCustomer
                      ? 'bg-white text-slate-800 border border-slate-200/80 rounded-tl-sm'
                      : isBot
                      ? 'bg-blue-50 text-blue-950 border border-blue-200 rounded-tr-sm'
                      : 'bg-blue-600 text-white rounded-tr-sm'
                  } ${isSelectedForAction ? 'ring-2 ring-blue-400/80 ring-offset-1' : ''}`}
                >
                  {resolvedMediaUrl && (msg.type === 'IMAGE' || (!msg.type && !resolvedMediaUrl.includes('.ogg'))) && (
                    <div className="mb-2 relative group">
                      <img
                        src={resolvedMediaUrl}
                        alt="attachment"
                        onClick={() => setLightboxUrl(resolvedMediaUrl)}
                        className="rounded-lg max-h-60 object-cover cursor-zoom-in"
                      />
                      <button
                        type="button"
                        onClick={() => setLightboxUrl(resolvedMediaUrl)}
                        className="absolute bottom-1.5 right-1.5 p-1 rounded-md bg-black/55 text-white opacity-80 hover:opacity-100"
                        title={isMy ? 'ပုံချဲ့ကြည့်မည်' : 'Zoom'}
                      >
                        <ZoomIn size={13} />
                      </button>
                    </div>
                  )}

                  {resolvedMediaUrl && msg.type === 'AUDIO' && (
                    <div className="mb-1.5">
                      <audio controls preload="metadata" src={resolvedMediaUrl} className="max-w-[240px] h-9" />
                    </div>
                  )}

                  {resolvedMediaUrl && msg.type === 'VIDEO' && (
                    <div className="mb-2">
                      <video controls preload="metadata" src={resolvedMediaUrl} className="rounded-lg max-h-60 max-w-full" />
                    </div>
                  )}

                  {resolvedMediaUrl && msg.type === 'FILE' && (
                    <a
                      href={resolvedMediaUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      download
                      className={`mb-2 flex items-center gap-2 p-2.5 rounded-xl border text-xs font-medium ${
                        isCustomer || isBot
                          ? 'bg-slate-50 border-slate-200 text-slate-800 hover:bg-slate-100'
                          : 'bg-blue-700/60 border-blue-400/40 text-white hover:bg-blue-700'
                      }`}
                    >
                      <FileText size={16} className="shrink-0" />
                      <span className="truncate flex-1">{msg.content || 'Document'}</span>
                      <Download size={14} className="shrink-0" />
                    </a>
                  )}

                  <div className="whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere] break-words select-text cursor-text selectable-text msg-bubble-touch">
                    {renderFormattedContent(msg.content, isCustomer, isBot)}
                  </div>
                </div>

                <div className="flex items-center gap-1.5 mt-1 px-0.5 text-[10px] text-slate-400">
                  {!isCustomer && (
                    <span className="inline-flex items-center gap-1">
                      {msg.status === 'sending' ? (
                        <Check size={12} className="text-slate-400" />
                      ) : msg.status === 'failed' ? (
                        <span className="text-rose-600 font-bold">!</span>
                      ) : msg.readAt || msg.status === 'read' ? (
                        <CheckCheck size={12} className="text-emerald-500" />
                      ) : msg.status === 'delivered' ? (
                        <CheckCheck size={12} className="text-blue-500" />
                      ) : (
                        <CheckCheck size={12} className="text-slate-400" />
                      )}
                      <span>
                        {msg.status === 'sending'
                          ? isMy
                            ? 'ပေးပို့နေသည်...'
                            : 'Sending...'
                          : msg.status === 'failed'
                          ? isMy
                            ? 'မအောင်မြင်ပါ'
                            : 'Failed'
                          : msg.readAt || msg.status === 'read'
                          ? isMy
                            ? 'ဖတ်ပြီး'
                            : 'Read'
                          : msg.status === 'delivered'
                          ? isMy
                            ? 'ရောက်ရှိပြီး'
                            : 'Delivered'
                          : isMy
                          ? 'ပေးပို့ပြီး'
                          : 'Sent'}
                      </span>
                    </span>
                  )}
                  {msg.content && (
                    <button
                      type="button"
                      onClick={() => handleCopyText(msg.id, msg.content)}
                      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md transition ${
                        isCopied
                          ? 'text-emerald-600 bg-emerald-50 font-semibold'
                          : 'text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 active:bg-slate-200'
                      }`}
                      title={isMy ? 'စာသား ကူးယူမည်' : 'Copy text'}
                    >
                      {isCopied ? <Check size={11} /> : <Copy size={11} />}
                      <span>{isCopied ? (isMy ? 'ကူးယူပြီး' : 'Copied') : isMy ? 'ကူးယူ' : 'Copy'}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => openMessageMenu(msg)}
                    className="inline-flex items-center p-1 rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 active:bg-slate-200 transition"
                    title="Copy, Edit, Forward, Delete"
                  >
                    <MoreHorizontal size={13} />
                  </button>
                </div>
              </div>
            );
          })
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Typing Indicator Banner */}
      {typingAgents.length > 0 && (
        <div className="px-4 py-1.5 bg-slate-50 border-t border-slate-100 text-[11px] text-slate-500 flex items-center gap-2">
          <span className="flex gap-0.5">
            <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-bounce" />
            <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-bounce" style={{ animationDelay: '0.15s' }} />
            <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-bounce" style={{ animationDelay: '0.3s' }} />
          </span>
          <span className="font-medium">
            {isMy ? `${typingAgents.join(', ')} စာရိုက်နေသည်...` : `${typingAgents.join(', ')} is typing...`}
          </span>
        </div>
      )}

      {/* Canned Response Drawer */}
      {showCannedDrawer && (
        <CannedResponseDrawer
          cannedResponses={cannedResponses}
          searchQuery={inputText}
          onSelect={(content) => {
            setInputText(content);
            setShowCannedDrawer(false);
          }}
          onCreateCanned={onCreateCanned}
          onDeleteCanned={onDeleteCanned}
          onClose={() => setShowCannedDrawer(false)}
          lang={lang}
        />
      )}

      {/* Input Box & Toolbar */}
      <footer className="border-t border-slate-200 p-2 sm:p-3.5 bg-white relative w-full max-w-full overflow-hidden">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*,audio/*,video/*,.pdf,.doc,.docx,.xls,.xlsx,.txt,.csv"
          onChange={handleFileSelected}
          className="hidden"
        />

        {mediaError && (
          <div className="mb-2 px-3 py-1.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-center justify-between">
            <span>{mediaError}</span>
            <button type="button" onClick={() => setMediaError(null)} className="text-rose-500 ml-2">
              <X size={14} />
            </button>
          </div>
        )}

        {/* Pending Attachment Preview */}
        {pendingFile && (
          <div className="mb-2 p-2.5 rounded-xl bg-blue-50/70 border border-blue-200 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              {pendingPreviewUrl ? (
                <img src={pendingPreviewUrl} alt="preview" className="w-11 h-11 rounded-lg object-cover shrink-0 border border-blue-200" />
              ) : (
                <div className="w-10 h-10 rounded-lg bg-blue-100 text-blue-600 flex items-center justify-center shrink-0">
                  <FileText size={18} />
                </div>
              )}
              <div className="min-w-0">
                <p className="text-xs font-bold text-slate-800 truncate">{pendingFile.name}</p>
                <p className="text-[10px] text-slate-500">{(pendingFile.size / 1024).toFixed(1)} KB</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setPendingFile(null)}
              disabled={isUploadingMedia}
              className="p-1.5 text-slate-500 hover:text-rose-600 rounded-lg"
            >
              <X size={16} />
            </button>
          </div>
        )}

        {/* Voice Recording Active Bar */}
        {isRecording ? (
          <div className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-rose-50 border border-rose-200">
            <div className="flex items-center gap-2 text-rose-700 text-xs font-bold">
              <span className="w-2.5 h-2.5 rounded-full bg-rose-600 animate-pulse" />
              <span>{isMy ? 'အသံသွင်းနေသည်...' : 'Recording...'}</span>
              <span className="font-mono text-rose-900">{formatDuration(recordingSeconds)}</span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => stopVoiceRecording(true)}
                className="px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-600 text-xs font-semibold flex items-center gap-1 hover:bg-slate-100"
              >
                <Trash2 size={13} />
                <span>{isMy ? 'ဖျက်မည်' : 'Cancel'}</span>
              </button>
              <button
                type="button"
                onClick={() => stopVoiceRecording(false)}
                className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold flex items-center gap-1 shadow-sm"
              >
                <Square size={11} />
                <span>{isMy ? 'ပို့မည်' : 'Send'}</span>
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Edit Mode Bar */}
            {editingMsg && (
              <div className="mb-2 px-3 py-2 rounded-xl bg-blue-50 border border-blue-200 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <Pencil size={14} className="text-blue-600 shrink-0" />
                  <div className="min-w-0">
                    <p className="text-[11px] font-bold text-blue-700">
                      {isMy ? 'မက်ဆေ့ခ်ျ ပြင်ဆင်နေသည်...' : 'Editing message...'}
                    </p>
                    <p className="text-[11px] text-slate-600 truncate">
                      {stripHtmlForPlain(editingMsg.content || '')}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={cancelEditMode}
                  disabled={isSavingEdit}
                  className="p-1 text-slate-500 hover:text-rose-600 rounded-lg shrink-0"
                  title={isMy ? 'ပြင်ဆင်မှု ပယ်ဖျက်မည်' : 'Cancel edit'}
                >
                  <X size={15} />
                </button>
              </div>
            )}

            {/* Toggle Mode: Customer Reply vs Internal Note */}
            {!editingMsg && (
              <div className="flex items-center justify-between gap-1 mb-1.5 w-full overflow-x-auto no-scrollbar py-0.5">
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    onClick={() => setIsInternalNote(false)}
                    className={`px-2 py-0.5 rounded-md text-[11px] sm:text-xs font-semibold transition-colors shrink-0 ${
                      !isInternalNote
                        ? 'bg-blue-100 text-blue-700 font-bold'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    {isMy ? 'စာပြန်ရန်' : 'Reply'}
                  </button>
                  <button
                    onClick={() => setIsInternalNote(true)}
                    className={`px-2 py-0.5 rounded-md text-[11px] sm:text-xs font-semibold flex items-center gap-1 transition-colors shrink-0 ${
                      isInternalNote
                        ? 'bg-amber-100 text-amber-800 font-bold'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <Lock size={11} />
                    <span>{isMy ? 'အတွင်းမှတ်ချက်' : 'Internal Note'}</span>
                  </button>
                </div>

                <button
                  onClick={() => setShowCannedDrawer(!showCannedDrawer)}
                  className="flex items-center gap-0.5 text-[11px] sm:text-xs text-blue-600 hover:text-blue-700 font-medium px-1.5 py-0.5 rounded shrink-0"
                >
                  <Zap size={12} className="text-amber-500" />
                  <span>{isMy ? 'ဖြတ်လမ်း (/)' : 'Quick Reply (/)'}</span>
                </button>
              </div>
            )}

            {/* Input Textarea & Action Buttons */}
            <div
              className={`flex items-end gap-1.5 sm:gap-2 border rounded-xl p-2 sm:p-2.5 transition-all w-full ${
                editingMsg
                  ? 'bg-blue-50/40 border-blue-400 ring-2 ring-blue-500/20'
                  : isInternalNote
                  ? 'bg-amber-50/50 border-amber-300 ring-2 ring-amber-400/20'
                  : 'border-slate-300 focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-500/20'
              }`}
            >
              <textarea
                ref={composerRef}
                value={inputText}
                onChange={(e) => triggerTypingUpdate(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder={
                  editingMsg
                    ? isMy
                      ? 'ပြင်ဆင်မည့် စာသား ရေးသားပါ... (Esc နှိပ်၍ ပယ်ဖျက်နိုင်သည်)'
                      : 'Edit message... (Press Esc to cancel)'
                    : pendingFile
                    ? isMy
                      ? 'ပုံ/ဖိုင် နှင့်အတူ တွဲပို့မည့် စာသား (Optional)...'
                      : 'Add a caption for file (Optional)...'
                    : isInternalNote
                    ? isMy
                      ? 'အတွင်းမှတ်ချက် ရေးရန်...'
                      : 'Write an internal team note...'
                    : isMy
                    ? 'မက်ဆေ့ခ်ျ ရေးသားပါ... (/ shortcut)'
                    : 'Type a message... (/ shortcut)'
                }
                rows={2}
                className="flex-1 min-w-0 bg-transparent border-none outline-none resize-none text-xs sm:text-sm text-slate-800 placeholder-slate-400"
              />

              <div className="flex items-center gap-1 shrink-0">
                {onSendMedia && !isInternalNote && !editingMsg && (
                  <>
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={isUploadingMedia}
                      title={isMy ? 'ပုံ / ဖိုင် တွဲပို့ရန်' : 'Attach image / file'}
                      className="p-1.5 sm:p-2 text-slate-500 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors shrink-0 disabled:opacity-40"
                    >
                      <Paperclip size={17} />
                    </button>

                    <button
                      type="button"
                      onClick={startVoiceRecording}
                      disabled={isUploadingMedia || !!pendingFile}
                      title={isMy ? 'အသံဖိုင် ပို့ရန် (Voice Message)' : 'Record voice message'}
                      className="p-1.5 sm:p-2 text-slate-500 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition-colors shrink-0 disabled:opacity-40"
                    >
                      <Mic size={17} />
                    </button>
                  </>
                )}

                <button
                  onClick={handleSend}
                  disabled={isUploadingMedia || isSavingEdit || (!inputText.trim() && !pendingFile)}
                  title={editingMsg ? (isMy ? 'ပြင်ဆင်ချက် သိမ်းမည်' : 'Save edit') : isMy ? 'ပေးပို့မည်' : 'Send'}
                  className={`p-2 sm:p-2.5 rounded-lg text-white transition-all shrink-0 ${
                    inputText.trim() || pendingFile
                      ? editingMsg
                        ? 'bg-emerald-600 hover:bg-emerald-700 shadow-md shadow-emerald-500/20'
                        : isInternalNote
                        ? 'bg-amber-600 hover:bg-amber-700'
                        : 'bg-blue-600 hover:bg-blue-700 shadow-md shadow-blue-500/20'
                      : 'bg-slate-300 cursor-not-allowed'
                  }`}
                >
                  {isUploadingMedia || isSavingEdit ? (
                    <Loader2 size={15} className="animate-spin" />
                  ) : editingMsg ? (
                    <Check size={15} />
                  ) : (
                    <Send size={15} />
                  )}
                </button>
              </div>
            </div>
          </>
        )}
      </footer>

      {/* Long-Press / Right-Click Message Action Sheet Modal */}
      {actionMenuMsg && (
        <div
          className="fixed inset-0 z-[65] bg-slate-900/50 backdrop-blur-[2px] flex items-end sm:items-center justify-center p-0 sm:p-4 animate-in fade-in duration-150"
          onClick={() => {
            if (isDeletingMsg) return;
            setActionMenuMsg(null);
            setConfirmDeleteMsg(false);
            setActionMenuError(null);
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full sm:max-w-sm bg-white rounded-t-3xl sm:rounded-2xl shadow-2xl border border-slate-200 overflow-hidden pb-safe"
          >
            <div className="px-4 py-3 border-b border-slate-100 bg-slate-50/80 flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-[11px] font-bold text-slate-500 uppercase tracking-wide">
                  {actionMenuMsg.isInternal
                    ? isMy
                      ? 'အတွင်းမှတ်ချက်'
                      : 'Internal Note'
                    : actionMenuMsg.senderName}
                </p>
                <p className="text-xs text-slate-800 line-clamp-2 mt-0.5 break-words">
                  {stripHtmlForPlain(actionMenuMsg.content || '') || '[Media Attachment]'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (isDeletingMsg) return;
                  setActionMenuMsg(null);
                  setConfirmDeleteMsg(false);
                  setActionMenuError(null);
                }}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-lg shrink-0"
              >
                <X size={16} />
              </button>
            </div>

            {actionMenuError && (
              <div className="mx-3 mt-3 px-3 py-2 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs">
                {actionMenuError}
              </div>
            )}

            <div className="p-2.5 space-y-1">
              {actionMenuMsg.content && (
                <button
                  type="button"
                  onClick={() => {
                    const msg = actionMenuMsg;
                    setActionMenuMsg(null);
                    setConfirmDeleteMsg(false);
                    handleCopyText(msg.id, msg.content);
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-semibold text-slate-800 hover:bg-slate-100 active:bg-slate-200 transition text-left"
                >
                  <Copy size={17} className="text-slate-600 shrink-0" />
                  <span>{isMy ? 'ကူးယူရန် (Copy)' : 'Copy'}</span>
                </button>
              )}

              {onEditMessage && actionMenuMsg.senderType !== 'CUSTOMER' && (
                <button
                  type="button"
                  onClick={() => startEditMessage(actionMenuMsg)}
                  className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-semibold text-blue-700 hover:bg-blue-50 active:bg-blue-100 transition text-left"
                >
                  <Pencil size={17} className="text-blue-600 shrink-0" />
                  <span>{isMy ? 'ပြင်ဆင်ရန် (Edit)' : 'Edit'}</span>
                </button>
              )}

              {onForwardMessage && !actionMenuMsg.isInternal && (
                <button
                  type="button"
                  onClick={() => handleOpenForwardPicker(actionMenuMsg)}
                  className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-semibold text-emerald-700 hover:bg-emerald-50 active:bg-emerald-100 transition text-left"
                >
                  <Forward size={17} className="text-emerald-600 shrink-0" />
                  <span>{isMy ? 'ဆင့်ပို့ရန် (Forward)' : 'Forward'}</span>
                </button>
              )}

              {onDeleteMessage && (
                <>
                  {!confirmDeleteMsg ? (
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteMsg(true)}
                      className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-semibold text-rose-600 hover:bg-rose-50 active:bg-rose-100 transition text-left"
                    >
                      <Trash2 size={17} className="text-rose-600 shrink-0" />
                      <span>{isMy ? 'ဖျက်ရန် (Delete)' : 'Delete'}</span>
                    </button>
                  ) : (
                    <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 space-y-2 mt-1">
                      <p className="text-xs font-bold text-rose-800">
                        {isMy ? 'ဤမက်ဆေ့ခ်ျကို ဖျက်မည်မှာ သေချာပါသလား?' : 'Delete this message?'}
                      </p>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={handleConfirmDeleteMessage}
                          disabled={isDeletingMsg}
                          className="flex-1 py-2 px-3 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold flex items-center justify-center gap-1.5 disabled:opacity-60"
                        >
                          {isDeletingMsg && <Loader2 size={13} className="animate-spin" />}
                          <span>{isMy ? 'သေချာသည်၊ ဖျက်မည်' : 'Yes, Delete'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteMsg(false)}
                          disabled={isDeletingMsg}
                          className="py-2 px-3 rounded-lg bg-white border border-slate-200 text-slate-700 text-xs font-semibold hover:bg-slate-100"
                        >
                          {isMy ? 'မဖျက်တော့ပါ' : 'Cancel'}
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Forward Message Conversation Picker Modal */}
      {forwardMsg && (
        <div
          className="fixed inset-0 z-[66] bg-slate-900/55 backdrop-blur-[2px] flex items-end sm:items-center justify-center p-0 sm:p-4 animate-in fade-in duration-150"
          onClick={() => {
            if (forwardingConvId) return;
            setForwardMsg(null);
            setForwardError(null);
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full sm:max-w-md bg-white rounded-t-3xl sm:rounded-2xl shadow-2xl border border-slate-200 flex flex-col max-h-[82vh] overflow-hidden"
          >
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <div className="flex items-center gap-2">
                <Forward size={17} className="text-emerald-600" />
                <h3 className="text-sm font-bold text-slate-900">
                  {isMy ? 'မက်ဆေ့ခ်ျ ဆင့်ပို့မည့် Chat ရွေးချယ်ပါ' : 'Forward Message To'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (forwardingConvId) return;
                  setForwardMsg(null);
                  setForwardError(null);
                }}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-lg"
              >
                <X size={17} />
              </button>
            </div>

            <div className="px-4 py-2.5 border-b border-slate-100 bg-slate-50/50">
              <p className="text-[11px] text-slate-500 mb-1.5 line-clamp-2 break-words">
                “{stripHtmlForPlain(forwardMsg.content || '') || '[Media Attachment]'}”
              </p>
              <div className="relative">
                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={forwardSearch}
                  onChange={(e) => setForwardSearch(e.target.value)}
                  placeholder={isMy ? 'အမည် သို့မဟုတ် ဖုန်းနံပါတ်ဖြင့် ရှာရန်...' : 'Search by name or phone...'}
                  className="w-full pl-8 pr-3 py-2 text-xs bg-white border border-slate-200 rounded-xl outline-none focus:border-blue-500"
                />
              </div>
              {forwardError && (
                <div className="mt-2 px-3 py-1.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs">
                  {forwardError}
                </div>
              )}
            </div>

            <div className="flex-1 overflow-y-auto p-2 space-y-1">
              {conversations
                .filter((c) => {
                  if (!c || c.status === 'CLOSED') return false;
                  const q = forwardSearch.trim().toLowerCase();
                  if (!q) return true;
                  return (
                    (c.customer?.name || '').toLowerCase().includes(q) ||
                    (c.customer?.phone || '').toLowerCase().includes(q) ||
                    (c.channelType || '').toLowerCase().includes(q)
                  );
                })
                .map((targetConv) => {
                  const isCurrent = targetConv.id === conversation?.id;
                  const isBusy = forwardingConvId === targetConv.id;
                  return (
                    <button
                      key={targetConv.id}
                      type="button"
                      disabled={!!forwardingConvId}
                      onClick={() => handleForwardToConv(targetConv.id)}
                      className="w-full flex items-center justify-between gap-2.5 p-2.5 rounded-xl hover:bg-slate-100 active:bg-slate-200 transition text-left disabled:opacity-60"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="w-9 h-9 rounded-full bg-blue-100 text-blue-700 flex items-center justify-center font-bold text-xs shrink-0">
                          {targetConv.customer?.name ? targetConv.customer.name.slice(0, 2).toUpperCase() : 'CU'}
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs font-bold text-slate-900 truncate">
                              {targetConv.customer?.name || (isMy ? 'ဧည့်သည်ဝယ်သူ' : 'Guest Customer')}
                            </span>
                            <ChannelBadge channel={targetConv.channelType} showLabel={false} />
                            {isCurrent && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 font-semibold shrink-0">
                                {isMy ? 'လက်ရှိ Chat' : 'Current'}
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-slate-500 truncate mt-0.5">
                            {targetConv.lastMessageSnippet || targetConv.customer?.phone || 'Chat'}
                          </p>
                        </div>
                      </div>
                      <span className="shrink-0 text-xs font-semibold text-emerald-600 flex items-center gap-1">
                        {isBusy ? <Loader2 size={14} className="animate-spin" /> : <Forward size={14} />}
                        <span>{isMy ? 'ပို့မည်' : 'Send'}</span>
                      </span>
                    </button>
                  );
                })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
