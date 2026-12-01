import { useEffect, useRef } from 'react';
import { io, Socket } from 'socket.io-client';
import { SOCKET_EVENTS } from '@chatechat/shared-types';
import { getApiBaseUrl } from '../lib/api-config';

interface UseSocketProps {
  organizationId: string;
  agentId: string;
  token?: string | null;
  onIncomingMessage?: (data: any) => void;
  onOutgoingMessage?: (data: any) => void;
  onMessageUpdated?: (data: any) => void;
  onMessageDeleted?: (data: any) => void;
  onConversationAssigned?: (data: any) => void;
  onConversationResolved?: (data: any) => void;
  onAgentTyping?: (data: { conversationId: string; agentId?: string; agentName?: string; isTyping?: boolean }) => void;
  onMessageDelivered?: (data: { conversationId: string; messageId?: string; clientMessageId?: string; deliveredAt?: string }) => void;
  onAgentStatusUpdate?: (data: { organizationId: string; onlineAgentIds: string[] }) => void;
  onReconnect?: () => void;
}

export function useSocket({
  organizationId,
  agentId,
  token,
  onIncomingMessage,
  onOutgoingMessage,
  onMessageUpdated,
  onMessageDeleted,
  onConversationAssigned,
  onConversationResolved,
  onAgentTyping,
  onMessageDelivered,
  onAgentStatusUpdate,
  onReconnect,
}: UseSocketProps) {
  const socketRef = useRef<Socket | null>(null);
  const hasConnectedRef = useRef(false);

  const onIncomingMessageRef = useRef(onIncomingMessage);
  onIncomingMessageRef.current = onIncomingMessage;

  const onOutgoingMessageRef = useRef(onOutgoingMessage);
  onOutgoingMessageRef.current = onOutgoingMessage;

  const onMessageUpdatedRef = useRef(onMessageUpdated);
  onMessageUpdatedRef.current = onMessageUpdated;

  const onMessageDeletedRef = useRef(onMessageDeleted);
  onMessageDeletedRef.current = onMessageDeleted;

  const onConversationAssignedRef = useRef(onConversationAssigned);
  onConversationAssignedRef.current = onConversationAssigned;

  const onConversationResolvedRef = useRef(onConversationResolved);
  onConversationResolvedRef.current = onConversationResolved;

  const onAgentTypingRef = useRef(onAgentTyping);
  onAgentTypingRef.current = onAgentTyping;

  const onMessageDeliveredRef = useRef(onMessageDelivered);
  onMessageDeliveredRef.current = onMessageDelivered;

  const onAgentStatusUpdateRef = useRef(onAgentStatusUpdate);
  onAgentStatusUpdateRef.current = onAgentStatusUpdate;

  const onReconnectRef = useRef(onReconnect);
  onReconnectRef.current = onReconnect;

  useEffect(() => {
    if (!token) {
      socketRef.current = null;
      return;
    }

    hasConnectedRef.current = false;
    const socketUrl = getApiBaseUrl();
    const socket = io(socketUrl, {
      transports: ['websocket', 'polling'],
      auth: { token },
    });

    socketRef.current = socket;

    socket.on('connect', () => {
      console.log('Connected to ChateChat Real-Time Server');
      socket.emit(SOCKET_EVENTS.AGENT_AUTH, { organizationId, agentId });
      if (hasConnectedRef.current) {
        onReconnectRef.current?.();
      }
      hasConnectedRef.current = true;
    });

    const handleIncoming = (data: any) => {
      console.log('⚡ [SOCKET EVENT RECEIVED] Inbound customer message:', data);
      if (onIncomingMessageRef.current) onIncomingMessageRef.current(data);
    };

    const handleOutgoing = (data: any) => {
      console.log('⚡ [SOCKET EVENT RECEIVED] Outbound message:', data);
      if (onOutgoingMessageRef.current) onOutgoingMessageRef.current(data);
    };

    // Clean single-listener registrations (no duplicates)
    socket.on('chat:incoming_message', handleIncoming);
    socket.on('chat:outgoing_message', handleOutgoing);

    socket.on(SOCKET_EVENTS.CONVERSATION_ASSIGNED, (data) => {
      if (onConversationAssignedRef.current) onConversationAssignedRef.current(data);
    });

    socket.on(SOCKET_EVENTS.CONVERSATION_RESOLVED, (data) => {
      if (onConversationResolvedRef.current) onConversationResolvedRef.current(data);
    });

    socket.on(SOCKET_EVENTS.AGENT_TYPING, (data) => {
      onAgentTypingRef.current?.(data);
    });

    socket.on(SOCKET_EVENTS.MESSAGE_DELIVERED, (data) => {
      onMessageDeliveredRef.current?.(data);
    });

    socket.on(SOCKET_EVENTS.AGENT_STATUS_UPDATE, (data) => {
      onAgentStatusUpdateRef.current?.(data);
    });

    socket.on(SOCKET_EVENTS.MESSAGE_UPDATED, (data) => {
      onMessageUpdatedRef.current?.(data);
    });

    socket.on(SOCKET_EVENTS.MESSAGE_DELETED, (data) => {
      onMessageDeletedRef.current?.(data);
    });

    return () => {
      socket.off('chat:incoming_message', handleIncoming);
      socket.off('chat:outgoing_message', handleOutgoing);
      socket.off(SOCKET_EVENTS.CONVERSATION_ASSIGNED);
      socket.off(SOCKET_EVENTS.CONVERSATION_RESOLVED);
      socket.off(SOCKET_EVENTS.AGENT_TYPING);
      socket.off(SOCKET_EVENTS.MESSAGE_DELIVERED);
      socket.off(SOCKET_EVENTS.AGENT_STATUS_UPDATE);
      socket.off(SOCKET_EVENTS.MESSAGE_UPDATED);
      socket.off(SOCKET_EVENTS.MESSAGE_DELETED);
      socket.disconnect();
    };
  }, [organizationId, agentId, token]);

  const joinConversation = (conversationId: string) => {
    socketRef.current?.emit(SOCKET_EVENTS.AGENT_JOIN_CONVERSATION, { conversationId });
  };

  const leaveConversation = (conversationId: string) => {
    socketRef.current?.emit(SOCKET_EVENTS.AGENT_LEAVE_CONVERSATION, { conversationId });
  };

  const emitTyping = (conversationId: string, isTyping: boolean) => {
    socketRef.current?.emit(SOCKET_EVENTS.AGENT_TYPING, { conversationId, isTyping });
  };

  const sendOutgoingMessage = (payload: {
    conversationId: string;
    agentId: string;
    agentName: string;
    content: string;
    mediaUrl?: string;
    clientMessageId?: string;
  }) => {
    socketRef.current?.emit(SOCKET_EVENTS.OUTGOING_MESSAGE, payload);
  };

  return {
    socket: socketRef.current,
    joinConversation,
    leaveConversation,
    emitTyping,
    sendOutgoingMessage,
  };
}
