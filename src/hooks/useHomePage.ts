'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import io, { type Socket } from 'socket.io-client';

import { User } from '@/types/User';
import { ChatItem, GroupConversation } from '@/types/Group';
import type { Message } from '@/types/Message';

declare global {
  interface Window {
    __globalReminderSchedulerActive?: boolean;
  }
}
import type { GlobalSearchMessage, GlobalSearchContact } from '@/components/(home)/HomeOverlays'; // Cập nhật đường dẫn nếu cần // Cập nhật đường dẫn nếu cần

// Kiểu dữ liệu cho bản ghi tin nhắn trả về từ API globalSearch
interface GlobalSearchMessageApi {
  _id: string;
  content: string;
  type: string;
  fileName?: string;
  timestamp: number;
  sender: string;
  senderName?: string;
  roomId: string;
  roomName?: string;
  isGroupChat?: boolean;
  partnerId?: string;
  partnerName?: string;
  fileUrl?: string;
  receiver?: string;
  displayRoomName?: string;
}

import { resolveSocketUrl, normalizeNoAccent } from '@/utils/utils';
import { useChatNotifications } from '@/hooks/useChatNotifications';

export function useHomePage(config?: { onlyGroups?: boolean; onlyPersonal?: boolean }) {
  const router = useRouter();
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const { playMessageSound } = useChatNotifications({});

  // State quản lý dữ liệu
  const [allUsers, setAllUsers] = useState<User[]>([]);
  const allUsersRef = useRef<User[]>([]);
  const [groups, setGroups] = useState<GroupConversation[]>([]);
  const [selectedChat, setSelectedChat] = useState<ChatItem | null>(null);
  const selectedChatRef = useRef<ChatItem | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [showCreateGroupModal, setShowCreateGroupModal] = useState(false);
  const socketRef = useRef<Socket | null>(null);

  const [showGlobalSearchModal, setShowGlobalSearchModal] = useState(false);
  const [globalSearchTerm, setGlobalSearchTerm] = useState('');
  const [globalSearchResults, setGlobalSearchResults] = useState<{
    contacts: GlobalSearchContact[];
    messages: GlobalSearchMessage[];
  }>({
    contacts: [],
    messages: [],
  });

  const [scrollToMessageId, setScrollToMessageId] = useState<string | null>(null);
  const [roomSearchKeyword, setRoomSearchKeyword] = useState<string | null>(null);
  const reminderTimersRef = useRef<Map<string, number>>(new Map());
  const scheduledReminderIdsRef = useRef<Set<string>>(new Set());

  // 🔥 Đồng bộ searchTerm từ sidebar sang globalSearchTerm
  useEffect(() => {
    setGlobalSearchTerm(searchTerm);
  }, [searchTerm]);

  useEffect(() => {
    allUsersRef.current = allUsers;
  }, [allUsers]);

  // 1. Hàm Fetch Data (User & Group)
  const fetchAllData = useCallback(async () => {
    if (!currentUser) return;

    // Fetch Users
    try {
      const res = await fetch('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'read', currentUserId: currentUser._id }),
      });
      const data = await res.json();
      const list = Array.isArray(data) ? data : data.data || [];
      setAllUsers(list.filter((u: User) => u._id !== currentUser._id));
    } catch (e) {
      console.error('Fetch users error:', e);
    }

    // Fetch Groups
    try {
      const res = await fetch('/api/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'readGroups', _id: currentUser._id }),
      });
      const data = await res.json();

      if (data.data) {
        setGroups(data.data);

        // Đồng bộ lại selectedChat (nếu đang mở 1 group) với dữ liệu mới nhất
        setSelectedChat((prev) => {
          if (!prev) return prev;

          // Chỉ áp dụng cho nhóm, chat 1-1 sẽ không có trong danh sách groups
          const maybeGroup = prev as GroupConversation;
          const isGroupChat = maybeGroup.isGroup === true || Array.isArray(maybeGroup.members);
          if (!isGroupChat) return prev;

          const updated = data.data.find((g: GroupConversation) => g._id === maybeGroup._id);
          // Nếu không tìm thấy nhóm trong danh sách mới (có thể đã bị giải tán), xóa selectedChat
          if (!updated) {
            return null;
          }
          return updated;
        });
      }
    } catch (e) {
      console.error('Fetch groups error:', e);
    }
  }, [currentUser]);

  // Hàm xử lý chọn Chat (Optimistic Update - Xóa badge)
  const handleSelectChat = useCallback((item: ChatItem) => {
    setSelectedChat(item);
    selectedChatRef.current = item;

    if ((item as GroupConversation).isGroup || (item as GroupConversation).members) {
      setGroups((prev) => prev.map((g) => (g._id === item._id ? { ...g, unreadCount: 0 } : g)));
    } else {
      setAllUsers((prev) => prev.map((u) => (u._id === item._id ? { ...u, unreadCount: 0 } : u)));
    }
  }, []);

  useEffect(() => {
    const handler = (e: Event) => {
      const d = (e as CustomEvent).detail || {};
      const userId = String(d.userId || d._id || '');
      if (!userId) return;

      const found = allUsersRef.current.find((u) => String(u._id) === userId) || null;
      const name = typeof d.name === 'string' ? d.name : found?.name || found?.username || 'Người dùng';
      const username = typeof d.username === 'string' ? d.username : found?.username || '';
      const avatar = typeof d.avatar === 'string' ? d.avatar : found?.avatar;

      if (found) {
        handleSelectChat(found);
        return;
      }

      const fallbackUser: User = {
        _id: userId,
        name: String(name || 'Người dùng'),
        username: String(username || userId),
      };
      if (avatar) fallbackUser.avatar = String(avatar);
      handleSelectChat(fallbackUser);
    };

    window.addEventListener('openDirectChat', handler as EventListener);
    return () => window.removeEventListener('openDirectChat', handler as EventListener);
  }, [handleSelectChat]);

  const handleSelectContact = useCallback(
    (contact: GlobalSearchContact) => {
      setShowGlobalSearchModal(false);
      setScrollToMessageId(null);

      // Tìm contact đầy đủ từ allUsers hoặc groups
      let fullContact: ChatItem | null = null;
      if (contact.isGroup) {
        fullContact = groups.find((g) => g._id === contact._id) ?? null;
      } else {
        fullContact = allUsers.find((u) => u._id === contact._id) ?? null;
      }

      if (fullContact) {
        // Chọn chat bằng hàm đã tối ưu
        handleSelectChat(fullContact);
      } else {
        console.warn('Contact not found:', contact._id);
      }
    },
    [groups, allUsers, handleSelectChat],
  );

  const handleGlobalSearch = useCallback(
    async (term: string) => {
      setGlobalSearchTerm(term);

      if (!term.trim() || !currentUser) {
        setGlobalSearchResults({ contacts: [], messages: [] });
        return;
      }

      const lowerCaseTerm = normalizeNoAccent(term);

      // 1. Lọc liên hệ/nhóm (Local - Instant)
      let allChats = [...groups, ...allUsers];
      if (config?.onlyGroups) {
        allChats = [...groups];
      } else if (config?.onlyPersonal) {
        allChats = [...allUsers];
      }

      const myId = String(currentUser._id);
      const contactResults: GlobalSearchContact[] = allChats
        .map((c) => {
          const isGroup = (c as GroupConversation).isGroup || !!(c as GroupConversation).members;
          let displayName = String(c.name || '').trim();
          if (!isGroup) {
            const u = c as User;
            if (u.nicknames?.[myId]) {
              displayName = String(u.nicknames[myId]).trim() || displayName || String(u.username || 'Người dùng');
            } else {
              displayName = String(u.name || u.username || 'Người dùng').trim();
            }
          }
          return { contact: c, isGroup, displayName };
        })
        .filter(({ contact, displayName }) => {
          if (contact.isHidden) return false;
          return normalizeNoAccent(displayName).includes(lowerCaseTerm);
        })
        .map(({ contact, isGroup, displayName }) => ({
          _id: contact._id,
          name: displayName,
          avatar: contact.avatar,
          isGroup,
        }))
        .slice(0, 10); // Giới hạn 10 kết quả

      // 2. Gọi API tìm kiếm tin nhắn (Backend)
      try {
        const res = await fetch('/api/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'globalSearch',
            data: {
              userId: currentUser._id,
              searchTerm: term,
              limit: 50,
            },
          }),
        });

        const messageData = await res.json();
        const allMessages = (messageData.data || []) as GlobalSearchMessageApi[];

        const messages: GlobalSearchMessage[] = allMessages
          .filter((msg: GlobalSearchMessageApi) =>
            ['text', 'image', 'file', 'sticker', 'video', 'reminder'].includes(msg.type),
          )
          .filter((msg) => !config?.onlyGroups || msg.isGroupChat)
          .map((msg: GlobalSearchMessageApi) => ({
            _id: msg._id,
            content: msg.content,
            type: msg.type as 'text' | 'image' | 'file' | 'sticker' | 'video' | 'reminder',
            fileName: msg.fileName,
            timestamp: msg.timestamp,
            sender: msg.sender,
            senderName: msg.senderName || '',
            roomId: msg.roomId,
            roomName: msg.roomName || '',
            isGroupChat: msg.isGroupChat || false,
            partnerId: msg.partnerId,
            partnerName: msg.partnerName,
            fileUrl: msg.fileUrl,
            receiver: msg.receiver,
            displayRoomName: msg.displayRoomName,
          }));

        setGlobalSearchResults({
          contacts: contactResults,
          messages,
        });
      } catch (e) {
        console.error('Global search API error:', e);
        setGlobalSearchResults({ contacts: contactResults, messages: [] });
      }
    },
    [currentUser, groups, allUsers, config?.onlyGroups, config?.onlyPersonal],
  );

  const getSocketBaseForRoom = useCallback(
    (roomId: string) => {
      const isGroupChat = groups.some((g) => String(g._id) === String(roomId));
      if (isGroupChat) {
        const g = groups.find((x) => String(x._id) === String(roomId)) as GroupConversation | undefined;
        const members = g ? g.members : [];
        return {
          roomId,
          sender: String(currentUser?._id || ''),
          senderName: currentUser?.name || '',
          isGroup: true,
          receiver: null,
          members,
        };
      }
      let receiver: string | null = null;
      if (roomId.includes('_')) {
        const parts = roomId.split('_');
        receiver = parts[0] === String(currentUser?._id || '') ? parts[1] : parts[0];
      }
      return {
        roomId,
        sender: String(currentUser?._id || ''),
        senderName: currentUser?.name || '',
        isGroup: false,
        receiver,
        members: [],
      };
    },
    [groups, currentUser],
  );

  const scheduleReminder = useCallback(
    (msg: Message) => {
      const idStr = String(msg._id);
      if (scheduledReminderIdsRef.current.has(idStr)) return;
      const at = (msg as Message & { reminderAt?: number }).reminderAt || msg.timestamp;
      const now = Date.now();
      const delay = Math.max(0, at - now);
      scheduledReminderIdsRef.current.add(idStr);
      const timerId = window.setTimeout(async () => {
        try {
          const res = await fetch('/api/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'fireReminder',
              messageId: msg._id,
              userId: String(currentUser?._id || ''),
            }),
          });
          const json = await res.json();
          const sockBase = getSocketBaseForRoom(String(msg.roomId));
          if (json?.success && json?.updated && typeof json?.notifyId === 'string') {
            socketRef.current?.emit('send_message', {
              ...sockBase,
              _id: json.notifyId,
              type: 'notify',
              content: `Đến giờ lịch hẹn: "${msg.content || ''}"`,
              timestamp: Date.now(),
              replyToMessageId: String(msg._id),
            });
          }
          if (json?.nextAt) {
            socketRef.current?.emit('edit_message', {
              _id: msg._id,
              roomId: msg.roomId,
              content: msg.content,
              newContent: msg.content,
              editedAt: Date.now(),
              originalContent: msg.originalContent || msg.content,
              reminderAt: json.nextAt,
              reminderNote: (msg as Message & { reminderNote?: string }).reminderNote,
            });
          }
        } catch {}
        scheduledReminderIdsRef.current.delete(idStr);
        const t = reminderTimersRef.current.get(idStr);
        if (t) reminderTimersRef.current.delete(idStr);
      }, delay);
      reminderTimersRef.current.set(idStr, timerId);
    },
    [currentUser, getSocketBaseForRoom],
  );

  const fetchAndScheduleReminders = useCallback(async () => {
    if (!currentUser) return;
    try {
      const res = await fetch('/api/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'readReminders',
          data: { userId: currentUser._id, limit: 5000, untilTs: Date.now() + 30 * 24 * 60 * 60 * 1000 },
        }),
      });
      const json = await res.json();
      const items: Message[] = Array.isArray(json?.data) ? (json.data as Message[]) : [];
      items.forEach((m) => scheduleReminder(m));
    } catch {}
  }, [currentUser, scheduleReminder]);

  useEffect(() => {
    if (!currentUser) return;
    if (typeof window !== 'undefined') {
      window.__globalReminderSchedulerActive = true;
    }
    void fetchAndScheduleReminders();
    const iv = setInterval(() => void fetchAndScheduleReminders(), 60000);
    return () => {
      clearInterval(iv);
      if (typeof window !== 'undefined') {
        window.__globalReminderSchedulerActive = false;
      }
    };
  }, [currentUser, fetchAndScheduleReminders]);

  // 🔥 HÀM MỞ / ĐÓNG MODAL TÌM KIẾM TOÀN CỤC (TOGGLE)
  const handleOpenGlobalSearch = useCallback(() => {
    setShowGlobalSearchModal((prev) => {
      const next = !prev;
      if (next) {
        // Khi mở modal, sync searchTerm từ sidebar sang globalSearchTerm nếu có
        // Chỉ reset nếu không có searchTerm từ sidebar
        if (!searchTerm.trim()) {
          setGlobalSearchTerm('');
          setGlobalSearchResults({ contacts: [], messages: [] });
        } else {
          // Nếu có searchTerm từ sidebar, sync và trigger search
          setGlobalSearchTerm(searchTerm);
          handleGlobalSearch(searchTerm);
        }
      }
      return next;
    });
  }, [searchTerm, handleGlobalSearch]);

  // Thay thế hàm handleNavigateToMessage trong useHomePage.ts
  const handleNavigateToMessage = useCallback(
    (message: GlobalSearchMessage, searchKeyword?: string) => {
      let targetChat: ChatItem | null = null;
      const myId = String(currentUser?._id);

      // 1. Tìm chat target
      if (message.isGroupChat === true && message.roomId) {
        targetChat = groups.find((g) => String(g._id) === String(message.roomId)) ?? null;
      } else if (message.isGroupChat === false) {
        let partnerId: string | null = null;
        if (message.partnerId) {
          partnerId = String(message.partnerId);
        } else if (message.roomId && message.roomId.includes('_')) {
          const parts = message.roomId.split('_');
          partnerId = parts[0] === myId ? parts[1] : parts[0];
        } else {
          const senderId = String(message.sender);
          const receiverId = message.receiver ? String(message.receiver) : null;
          partnerId = senderId === myId ? receiverId : senderId;
        }

        if (partnerId) {
          targetChat = allUsers.find((u) => String(u._id) === partnerId) ?? null;
        }
      }

      // 2. Nếu tìm thấy chat, mở và cuộn đến đúng tin nhắn vừa chọn
      if (targetChat) {
        setShowGlobalSearchModal(false);
        handleSelectChat(targetChat);

        if (searchKeyword && searchKeyword.trim()) {
          setRoomSearchKeyword(searchKeyword);
        }
        setTimeout(() => {
          setScrollToMessageId(String(message._id));
        }, 200);
      } else {
        // Fallback: Refetch data và thử lại
        console.warn('❌ Chat not found locally. Refetching data...');
        fetchAllData().then(() => {
          alert('Không tìm thấy cuộc trò chuyện. Đã tải lại dữ liệu, vui lòng thử lại.');
        });
      }
    },
    [groups, allUsers, currentUser, fetchAllData, handleSelectChat],
  );

  useEffect(() => {
    const fetchCurrentUser = async () => {
      setIsLoading(true);
      const isWidgetIframe =
        typeof window !== 'undefined' && window.location.pathname.startsWith('/chat-iframe');
      try {
        let user: unknown = null;
        try {
          const raw = localStorage.getItem('info_user');
          user = raw ? JSON.parse(raw) : null;
        } catch {}

        if (user && typeof user === 'object' && '_id' in (user as Record<string, unknown>) && (user as { _id?: unknown })._id) {
          setCurrentUser(user as User);
          return;
        }

        try {
          const res = await fetch('/api/users/me');
          const json = (await res.json().catch(() => null)) as { success?: unknown; user?: unknown } | null;
          const fromCookie = json && json.success === true ? json.user : null;
          if (
            fromCookie &&
            typeof fromCookie === 'object' &&
            '_id' in (fromCookie as Record<string, unknown>) &&
            (fromCookie as { _id?: unknown })._id
          ) {
            try {
              localStorage.setItem('info_user', JSON.stringify(fromCookie));
            } catch {}
            setCurrentUser(fromCookie as User);
            return;
          }
        } catch {}

        if (!isWidgetIframe) {
          router.push('/');
          return;
        }

        setCurrentUser(null);
      } catch {
        if (!isWidgetIframe) router.push('/');
        setCurrentUser(null);
      } finally {
        setIsLoading(false);
      }
    };
    fetchCurrentUser();

    const onStorage = (e: StorageEvent) => {
      if (e.key === 'info_user') {
        try {
          const next = e.newValue ? JSON.parse(e.newValue) : null;
          if (next && next._id) {
            setCurrentUser(next);
          }
        } catch {}
      }
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
    };
  }, [router]);

  // 3. Gọi Fetch Data lần đầu
  useEffect(() => {
    if (currentUser) fetchAllData();
  }, [currentUser, fetchAllData]);

  // 4. Kết nối Socket & Xử lý Realtime Sidebar
  useEffect(() => {
    selectedChatRef.current = selectedChat;
  }, [selectedChat]);

  // 4. Kết nối Socket & Xử lý Realtime Sidebar
  useEffect(() => {
    if (!currentUser) return;
    const endpoint = resolveSocketUrl();
    socketRef.current = io(endpoint, { transports: ['websocket'], withCredentials: false });
    socketRef.current.emit('join_room', currentUser._id);
    socketRef.current.emit('user_online', { userId: currentUser._id });
    const HEARTBEAT_MS = 60000; // 1 phút
    const hb = setInterval(() => {
      try {
        socketRef.current?.emit('heartbeat', { userId: currentUser._id });
      } catch {}
    }, HEARTBEAT_MS);

    socketRef.current.on(
      'presence_update',
      (payload: { userId: string; online: boolean; lastSeen?: number | null }) => {
        setAllUsers((prev) =>
          prev.map((u) =>
            String(u._id) === String(payload.userId)
              ? { ...u, online: payload.online, lastSeen: payload.lastSeen ?? u.lastSeen }
              : u,
          ),
        );
      },
    );

    const handleBeforeUnload = () => {
      try {
        socketRef.current?.emit('heartbeat', { userId: currentUser._id });
      } catch {}
    };
    window.addEventListener('beforeunload', handleBeforeUnload);

    socketRef.current.on(
      'update_sidebar',
      (data: {
        sender: string;
        receiver?: string;
        roomId: string;
        type: string;
        content?: string;
        isRecalled?: boolean;
        lastMessage?: string;
        timestamp?: number;
        senderName?: string;
        isGroup: boolean;
        members?: (string | { _id: string })[];
        groupName?: string;
      }) => {
        const isMyMsg = String(data.sender) === String(currentUser._id);
        const activeChatId = selectedChatRef.current?._id || null;

        // 1. Xác định tên người gửi
        let senderName = 'Người lạ';
        if (isMyMsg) {
          senderName = 'Bạn';
        } else {
          const foundUser = allUsersRef.current.find((u) => u._id === data.sender);
          if (foundUser) senderName = foundUser.name || 'Người lạ';
          if (data.senderName) senderName = data.senderName;
        }

        // 2. 🔥 Format nội dung tin nhắn - Ưu tiên lastMessage nếu có
        let contentDisplay = '';

        // Nếu server đã gửi kèm lastMessage (đã format sẵn), dùng luôn, trừ khi là recall để tự chèn prefix
        if (data.lastMessage && !data.isRecalled && data.type !== 'recall') {
          contentDisplay = data.lastMessage;
        }
        // Thu hồi: hiển thị kèm người thu hồi (1-1 và nhóm), "Bạn" nếu là mình
        else if (data.isRecalled || data.type === 'recall') {
          contentDisplay = data.isGroup
            ? isMyMsg
              ? 'Bạn: Tin nhắn đã được thu hồi'
              : `${senderName}: Tin nhắn đã được thu hồi`
            : 'Tin nhắn đã được thu hồi';
        }
        // Nếu là tin nhắn text bình thường
        else {
          const isTextLike = data.type === 'text' || data.type === 'notify';
          const rawContent = isTextLike ? data.content || '' : `[${data.type || 'Unknown'}]`;
          contentDisplay = `${senderName}: ${rawContent}`;
        }
        const isMsgType =
          data.type === 'text' ||
          data.type === 'image' ||
          data.type === 'file' ||
          data.type === 'sticker' ||
          data.type === 'video' ||
          data.type === 'notify';
        const soundEnabled =
          (currentUser as unknown as { notifications?: { soundEnabled?: boolean } })?.notifications?.soundEnabled !==
          false;
        if (!isMyMsg && isMsgType && soundEnabled) {
          playMessageSound();
        }
        // 3. CẬP NHẬT STATE
        if (data.isGroup) {
          setGroups((prev) => {
            const index = prev.findIndex((g) => g._id === data.roomId);
            if (index === -1) {
              const myId = String(currentUser._id);
              const memberIds = Array.isArray(data.members)
                ? data.members.map((m) => (typeof m === 'object' && m?._id ? String(m._id) : String(m))).filter(Boolean)
                : [];
              const iAmMember = memberIds.includes(myId);
              if (iAmMember) {
                const stubMembers = Array.isArray(data.members)
                  ? data.members.map((m) =>
                      typeof m === 'object' && m?._id
                        ? { _id: String(m._id), role: 'MEMBER', joinedAt: Date.now() }
                        : { _id: String(m), role: 'MEMBER', joinedAt: Date.now() },
                    )
                  : [];
                const stubGroup: GroupConversation = {
                  _id: String(data.roomId),
                  name: (data.groupName || data.senderName || 'Nhóm').trim() || 'Nhóm',
                  isGroup: true,
                  members: stubMembers,
                  createdBy: String(data.sender || ''),
                  unreadCount: 0,
                  lastMessage: contentDisplay,
                  lastMessageAt: data.timestamp || Date.now(),
                } as GroupConversation;
                const next = [stubGroup, ...prev];
                setTimeout(() => fetchAllData(), 200);
                return next;
              }
              fetchAllData();
              return prev;
            }
            const isActiveChat = activeChatId === data.roomId;

            // --- XỬ LÝ BIỆT DANH (GROUP NICKNAME) ---
            let displaySenderName = senderName;
            if (!isMyMsg) {
              const currentGroup = prev[index];
              const senderMember = currentGroup.members?.find(
                (m: import('@/types/Group').GroupMemberSchema | import('@/types/Group').MemberInfo | string) => {
                  const mId =
                    typeof m === 'object' && m && '_id' in m
                      ? String((m as import('@/types/Group').GroupMemberSchema)._id)
                      : String(m);
                  return mId === String(data.sender);
                },
              );
              // Kiểm tra nickname trong member
              if (senderMember && typeof senderMember === 'object') {
                const sm = senderMember as { _id: string; nickname?: string };
                if (sm.nickname) {
                  displaySenderName = sm.nickname;
                }
              }
            }

            // --- RE-FORMAT LAST MESSAGE NẾU CÓ BIỆT DANH ---
            let finalContentDisplay = contentDisplay;
            // Chỉ re-format nếu không phải là tin nhắn hệ thống (notify không người gửi) và không phải tin nhắn của mình
            // Nếu là recall, cũng cần xử lý
            if (!isMyMsg) {
              const isTextLike = data.type === 'text' || data.type === 'notify';
              const rawContent = data.content || '';

              if (data.isRecalled || data.type === 'recall') {
                finalContentDisplay = `${displaySenderName}: Tin nhắn đã được thu hồi`;
              } else if (isTextLike) {
                finalContentDisplay = `${displaySenderName}: ${rawContent}`;
              } else {
                // Image, file, sticker, etc.
                const typeLabel = data.type ? `[${data.type}]` : '[Tin nhắn]';
                finalContentDisplay = `${displaySenderName}: ${typeLabel}`;
              }
            }

            const updatedGroup = {
              ...prev[index],
              lastMessage: finalContentDisplay,
              lastMessageAt: data.timestamp || Date.now(),
              isRecall: data.isRecalled || false,
              unreadCount: isMyMsg || isActiveChat ? 0 : (prev[index].unreadCount || 0) + 1,
            };
            const newGroups = [...prev];
            newGroups.splice(index, 1);
            return [updatedGroup, ...newGroups];
          });
        } else {
          // --- Xử lý 1-1 (User List) ---
          const partnerId = isMyMsg ? data.receiver : data.sender;
          setAllUsers((prev) => {
            const index = prev.findIndex((u) => u._id === partnerId);
            if (index === -1) {
              fetchAllData();
              return prev;
            }
            const isActiveChat = activeChatId === partnerId;
            const updatedUser = {
              ...prev[index],
              lastMessage: contentDisplay,
              lastMessageAt: data.timestamp || Date.now(),
              isRecall: data.isRecalled || false,
              unreadCount: isMyMsg || isActiveChat ? 0 : (prev[index].unreadCount || 0) + 1,
            };
            const newUsers = [...prev];
            newUsers.splice(index, 1);
            return [updatedUser, ...newUsers];
          });
        }
      },
    );

    socketRef.current.on('group_members_updated', (payload: { roomId: string; members: { _id: string }[] }) => {
      const myId = String(currentUser._id);
      const nextMemberIds = Array.isArray(payload.members)
        ? payload.members.map((m) => String((m as { _id: string })._id))
        : [];
      const stillInGroup = nextMemberIds.includes(myId);
      if (!stillInGroup) {
        setGroups((prev) => prev.filter((g) => String(g._id) !== String(payload.roomId)));
        if (selectedChatRef.current && String(selectedChatRef.current._id) === String(payload.roomId)) {
          setSelectedChat(null);
        }
      }
    });
    socketRef.current.on('group_renamed', (payload: { roomId: string; groupName: string }) => {
      setGroups((prev) =>
        prev.map((g) => (String(g._id) === String(payload.roomId) ? { ...g, name: payload.groupName } : g)),
      );
      if (selectedChatRef.current && String(selectedChatRef.current._id) === String(payload.roomId)) {
        setSelectedChat((prev) => (prev ? { ...prev, name: payload.groupName } : prev));
      }
    });
    return () => {
      try {
        clearInterval(hb);
      } catch {}
      window.removeEventListener('beforeunload', handleBeforeUnload);
      socketRef.current?.disconnect();
    };
  }, [currentUser, fetchAllData, playMessageSound]);

  // 5. Xử lý Chat Action (Pin/Hide)
  const handleChatAction = useCallback(
    async (roomId: string, actionType: 'pin' | 'hide', isChecked: boolean, isGroupChat: boolean) => {
      if (!currentUser?._id) return;

      const apiRoute = isGroupChat ? '/api/groups' : '/api/users';

      try {
        const payload: {
          action: 'toggleChatStatus';
          _id: string;
          currentUserId: string;
          roomId: string;
          conversationId: string;
          data: { isPinned?: boolean; isHidden?: boolean };
        } = {
          action: 'toggleChatStatus',
          _id: currentUser._id,
          currentUserId: currentUser._id,
          roomId,
          conversationId: roomId,
          data: actionType === 'pin' ? { isPinned: isChecked } : { isHidden: isChecked },
        };

        const res = await fetch(apiRoute, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });

        if (res.ok) {
          if (isGroupChat) {
            setGroups((prev) =>
              prev.map((chat) => {
                if (chat._id === roomId) {
                  const updateField = actionType === 'pin' ? 'isPinned' : 'isHidden';
                  return { ...chat, [updateField]: isChecked };
                }
                return chat;
              }),
            );
          } else {
            setAllUsers((prev) =>
              prev.map((chat) => {
                if (chat._id === roomId) {
                  const updateField = actionType === 'pin' ? 'isPinned' : 'isHidden';
                  return { ...chat, [updateField]: isChecked };
                }
                return chat;
              }),
            );
          }

          setTimeout(() => {
            fetchAllData();
          }, 500);
        }
      } catch (error) {
        console.error(`Lỗi ${actionType} chat:`, error);
      }
    },
    [currentUser, fetchAllData],
  );

  return {
    currentUser,
    isLoading,
    allUsers,
    groups,
    selectedChat,
    searchTerm,
    setSearchTerm,
    showCreateGroupModal,
    setShowCreateGroupModal,
    showGlobalSearchModal,
    globalSearchTerm,
    globalSearchResults,
    scrollToMessageId,
    setScrollToMessageId,
    roomSearchKeyword,
    setRoomSearchKeyword,
    handleOpenGlobalSearch,
    handleGlobalSearch,
    handleSelectContact,
    handleNavigateToMessage,
    fetchAllData,
    handleChatAction,
    handleSelectChat,
    setSelectedChat,
  };
}
