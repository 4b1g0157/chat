import React, { useState, useEffect, useRef, useCallback } from 'react';
import { io } from 'socket.io-client';
import { encryptMessage, decryptMessage } from '../utils/crypto';
import SecurityVisualizer from './SecurityVisualizer';
import DesktopPet from './DesktopPet';

const API_BASE_URL = window.location.origin;

// 🆕 超過這個時間（毫秒）沒收到伺服器確認，就視為傳送失敗
const SEND_TIMEOUT_MS = 10000;

const formatTimestampToTime = (timestamp) => {
    if (!timestamp) return '';
    const tsMs = timestamp < 1e12 ? timestamp * 1000 : timestamp;
    return new Date(tsMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

// 🆕 把很長的密文縮成短識別碼：檔案訊息的密文可能有好幾 MB，
//    原本整串存進 localStorage 會超過容量，「已過期」清單就存不進去
const ctKey = (ciphertext) =>
    `cth:${ciphertext.length}:${ciphertext.slice(0, 40)}:${ciphertext.slice(-24)}`;

// 🆕 只允許 base64 的 data URL，避免對方傳 javascript: 之類的連結，點下去就在你的頁面執行程式
const isSafeDataUrl = (url) =>
    typeof url === 'string' && url.startsWith('data:') && /^data:[^,]*;base64,/.test(url.slice(0, 200));

// ───────────────────────────────────────────────
// 🆕 訊息傳送狀態相關的純函式
//   status: 'sending'（傳送中）| 'failed'（傳送失敗）| undefined/'sent'（已送出）
// ───────────────────────────────────────────────

// 依條件更新所有聊天室中符合的訊息；沒有任何變動時回傳原物件，避免多餘的 re-render
const updateMessagesWhere = (prev, predicate, patch) => {
    let changed = false;
    const next = {};
    Object.keys(prev).forEach((chatId) => {
        next[chatId] = prev[chatId].map((m) => {
            if (!predicate(m)) return m;
            changed = true;
            return { ...m, ...(typeof patch === 'function' ? patch(m) : patch) };
        });
    });
    return changed ? next : prev;
};

// 找出「最早送出、仍在等待確認」的那一則訊息（伺服器回傳沒帶識別資訊時的備援）
const findOldestSendingTempId = (prev) => {
    let oldest = null;
    Object.values(prev).forEach((list) => {
        list.forEach((m) => {
            if (m.status === 'sending' && m.clientTempId) {
                if (!oldest || (m.timestamp || 0) < (oldest.timestamp || 0)) oldest = m;
            }
        });
    });
    return oldest ? oldest.clientTempId : null;
};

// 建立「這個伺服器事件對應到哪一則本地訊息」的判斷函式
const buildTempMatcher = (prev, data, allowedStatuses) => {
    const tempId = data && typeof data === 'object' ? data.clientTempId : null;
    const ciphertext = data && typeof data === 'object' ? data.ciphertext : null;

    if (tempId || ciphertext) {
        return (m) =>
            m.isTemp &&
            allowedStatuses.includes(m.status) &&
            ((tempId && m.clientTempId === tempId) || (ciphertext && m.ciphertext === ciphertext));
    }

    // 伺服器沒帶任何識別資訊：退而求其次，處理最早一則「傳送中」的訊息
    const fallbackId = findOldestSendingTempId(prev);
    return (m) => fallbackId !== null && m.clientTempId === fallbackId && m.status === 'sending';
};

// 伺服器確認收到 → 標記為「已送出」
const applyMessageSent = (prev, data) => {
    const matcher = buildTempMatcher(prev, data, ['sending', 'failed']);
    return updateMessagesWhere(prev, matcher, (m) => ({
        status: 'sent',
        isTemp: false,
        ...(data && data.id !== undefined && data.id !== null ? { id: data.id } : {}),
        // 若先前因逾時被標成失敗（expireAt 已清掉），遲到的確認要重新開始銷毀倒數
        expireAt: m.expireAt ?? (m.duration > 0 ? Date.now() + m.duration * 1000 : null)
    }));
};

// 傳送失敗 → 標記為「傳送失敗」，並清掉銷毀倒數，讓使用者看得到這則失敗的訊息
const applyMessageFailed = (prev, data) => {
    const matcher = buildTempMatcher(prev, data, ['sending']);
    return updateMessagesWhere(prev, matcher, { status: 'failed', expireAt: null });
};

// 🆕 連線中斷時，所有「傳送中」的訊息都不可能再收到確認了，立刻標成失敗
const applyAllSendingFailed = (prev) =>
    updateMessagesWhere(prev, (m) => m.isTemp && m.status === 'sending', { status: 'failed', expireAt: null });

// 依訊息狀態取得要顯示的文字與顏色
const getSendStatusDisplay = (msg) => {
    if (msg.status === 'sending') return { label: '⏳ 傳送中', color: '#fbbf24' };
    if (msg.status === 'failed') return { label: '✗ 傳送失敗', color: '#f87171' };
    if (msg.is_read) return { label: '✓✓ 已讀', color: '#10b981' };
    return { label: '✓ 送出', color: '#94a3b8' };
};

export default function ChatRoom({ session, onLogout }) {
    const { token, user, privateKey } = session;

    const [contacts, setContacts] = useState([]);
    const [activeContact, setActiveContact] = useState(null);
    const [messages, setMessages] = useState({});
    const [inputMessage, setInputMessage] = useState('');

    const [destructTime, setDestructTime] = useState(60);

    const [visualizerEnabled, setVisualizerEnabled] = useState(true);
    const [activeVisualStep, setActiveVisualStep] = useState(null);
    const [latestVisualData, setLatestVisualData] = useState(null);

    const [expandedCryptoMsgId, setExpandedCryptoMsgId] = useState(null);

    const socketRef = useRef(null);
    const messagesEndRef = useRef(null);
    const expiredKeysRef = useRef(new Set());
    const pendingDeleteCiphertextsRef = useRef(new Set());

    // 🆕 記錄每則「傳送中」訊息的逾時計時器：clientTempId -> timeoutId
    const sendTimersRef = useRef(new Map());

    // 🔧 修正：用 ref 保存最新狀態，避免 Socket handler 讀到舊值，也避免因開關而重建連線
    const activeContactRef = useRef(null);
    const visualizerRef = useRef(true);
    useEffect(() => { activeContactRef.current = activeContact; }, [activeContact]);
    useEffect(() => { visualizerRef.current = visualizerEnabled; }, [visualizerEnabled]);

    // 🆕 讓計時器能讀到最新訊息，而不必把副作用塞在 setState 的 updater 裡
    const messagesRef = useRef({});
    useEffect(() => { messagesRef.current = messages; }, [messages]);

    // 🆕 元件卸載時清掉所有逾時計時器
    useEffect(() => {
        const timers = sendTimersRef.current;
        return () => {
            timers.forEach((t) => clearTimeout(t));
            timers.clear();
        };
    }, []);

    const storageKey = `e2ee_expired_msgs_${user.id}`;

    useEffect(() => {
        try {
            const saved = JSON.parse(localStorage.getItem(storageKey) || '[]');
            // 🆕 舊版會存 `id:數字`，SQLite 會重複使用被刪掉的 id，會誤殺新訊息，載入時一併清掉
            const cleaned = Array.isArray(saved)
                ? saved
                    .filter(k => typeof k === 'string' && !k.startsWith('id:'))
                    .map(k => (k.startsWith('ct:') ? ctKey(k.slice(3)) : k))   // 🆕 舊版整串密文 → 短識別碼
                : [];
            expiredKeysRef.current = new Set(cleaned);
        } catch (err) {
            console.error("Failed to load expired message keys", err);
            expiredKeysRef.current = new Set();
        }
    }, [storageKey]);

    const deleteMessageFromDb = useCallback(async (messageId) => {
        if (typeof messageId !== 'number' && !/^\d+$/.test(String(messageId))) {
            return;
        }
        try {
            await fetch(`${API_BASE_URL}/api/messages/${messageId}`, {
                method: 'DELETE',
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'ngrok-skip-browser-warning': 'true'
                }
            });
        } catch (err) {
            console.error("Failed to delete expired message from DB", messageId, err);
        }
    }, [token]);

    const markMessagesAsExpired = useCallback((expiredMsgs) => {
        if (!expiredMsgs || expiredMsgs.length === 0) return;
        let added = false;

        expiredMsgs.forEach((msg) => {
            // 🆕 修正：只用 ciphertext / clientTempId 當「已過期」的識別，不再用資料庫 id
            const keys = [];
            if (msg.ciphertext) keys.push(ctKey(msg.ciphertext));
            if (msg.clientTempId) keys.push(`temp:${msg.clientTempId}`);
            keys.forEach((key) => {
                if (!expiredKeysRef.current.has(key)) {
                    expiredKeysRef.current.add(key);
                    added = true;
                }
            });

            const hasNumericId = typeof msg.id === 'number' || /^\d+$/.test(String(msg.id));
            if (hasNumericId) {
                deleteMessageFromDb(msg.id);
            } else if (msg.ciphertext) {
                pendingDeleteCiphertextsRef.current.add(msg.ciphertext);
            }
        });

        if (added) {
            try {
                const list = Array.from(expiredKeysRef.current).slice(-500);
                localStorage.setItem(storageKey, JSON.stringify(list));
            } catch (err) {
                console.error("Failed to save expired message keys", err);
            }
        }
    }, [storageKey, deleteMessageFromDb]);

    const isMessageExpiredRecord = useCallback((msg) => {
        const candidates = [];   // 🆕 不再比對 id（id 會被 SQLite 重複使用）
        if (msg.clientTempId) candidates.push(`temp:${msg.clientTempId}`);
        if (msg.ciphertext) candidates.push(ctKey(msg.ciphertext));
        return candidates.some((k) => expiredKeysRef.current.has(k));
    }, []);

    const scrollToBottom = () => {
        messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    };

    // 1. Fetch Friends List
    useEffect(() => {
        const fetchFriends = async () => {
            try {
                const response = await fetch(`${API_BASE_URL}/api/friends`, {
                    headers: {
                        'Authorization': `Bearer ${token}`,
                        'ngrok-skip-browser-warning': 'true'
                    }
                });
                // 🔧 修正：原本這行寫在 try/catch 外面，response 不在作用域內會直接報 ReferenceError
                if (response.status === 401) { onLogout(); return; }
                if (response.ok) {
                    const data = await response.json();
                    setContacts(data);
                }
            } catch (err) {
                console.error("Failed to load friends", err);
            }
        };
        fetchFriends();
    }, [token]);

    // 2. Fetch Chat History when activeContact changes
    useEffect(() => {
        if (!activeContact) return;

        if (socketRef.current) {
            socketRef.current.emit('mark_read', { sender_id: activeContact.id });
        }

        const fetchHistory = async () => {
            try {
                const response = await fetch(`${API_BASE_URL}/api/messages/${activeContact.id}`, {
                    headers: {
                        'Authorization': `Bearer ${token}`,
                        'ngrok-skip-browser-warning': 'true'
                    }
                });
                if (response.status === 401) { onLogout(); return; } // 🔧 token 過期自動登出
                if (response.ok) {
                    const dbMessages = await response.json();
                    const activeDbMessages = dbMessages.filter((m) => !isMessageExpiredRecord(m));

                    const decryptedMessages = await Promise.all(activeDbMessages.map(async (msg) => {
                        try {
                            const isSentByMe = msg.sender_id === user.id;
                            const encryptedKey = isSentByMe ? msg.encrypted_key_sender : msg.encrypted_key_receiver;

                            const decResult = await decryptMessage(
                                msg.ciphertext,
                                msg.aes_iv,
                                encryptedKey,
                                privateKey
                            );

                            return {
                                ...msg,
                                plaintext: decResult.plaintext,
                                debug: decResult.debug,
                                isDecryptionError: false
                            };
                        } catch (err) {
                            console.error("Decryption error on message", msg.id, err);
                            return {
                                ...msg,
                                plaintext: "[🔒 訊息解密失敗：無效的私鑰或金鑰損毀]",
                                isDecryptionError: true
                            };
                        }
                    }));

                    // 🔧 修正：切換聯絡人再切回來時，沿用記憶體中訊息已有的銷毀倒數，
                    //    否則從 DB 重載的訊息會失去 expireAt，變成永遠不會被銷毀/刪除
                    setMessages(prev => {
                        const existing = prev[activeContact.id] || [];
                        const timerByCiphertext = new Map(
                            existing.filter(m => m.expireAt).map(m => [m.ciphertext, m])
                        );
                        const merged = decryptedMessages.map(m => {
                            const old = timerByCiphertext.get(m.ciphertext);
                            if (old) return { ...m, expireAt: old.expireAt, duration: old.duration };

                            // 🆕 伺服器現在會存 duration：用「送出時間 + 銷毀秒數」算出銷毀時刻，
                            //    重新整理頁面後訊息也會繼續倒數、到時間自動銷毀
                            const dur = typeof m.duration === 'number' ? m.duration : 0;
                            if (dur > 0 && m.timestamp) {
                                const sentMs = m.timestamp < 1e12 ? m.timestamp * 1000 : m.timestamp;
                                return { ...m, duration: dur, expireAt: sentMs + dur * 1000 };
                            }
                            return m;
                        });

                        // 🆕 「傳送中 / 傳送失敗」的本地訊息還不在 DB 裡，
                        //    重載歷史時要保留，否則切換聯絡人再切回來它們就消失了
                        const dbCiphertexts = new Set(decryptedMessages.map(m => m.ciphertext));
                        const localPending = existing.filter(m =>
                            (m.status === 'sending' || m.status === 'failed') &&
                            !dbCiphertexts.has(m.ciphertext)
                        );

                        return {
                            ...prev,
                            [activeContact.id]: [...merged, ...localPending]
                        };
                    });
                }
            } catch (err) {
                console.error("Failed to load history", err);
            }
        };
        fetchHistory();
    }, [activeContact, token, user.id, privateKey, isMessageExpiredRecord]);

    // 3. Socket.IO Setup
    useEffect(() => {
        socketRef.current = io(API_BASE_URL, {
            auth: { token: token },
            extraHeaders: {
                "ngrok-skip-browser-warning": "true"
            }
        });

        socketRef.current.on('connect', () => {
            console.log("Socket connected to server");
            socketRef.current.emit('join', { user_id: user.id });
        });

        socketRef.current.on('receive_message', async (msg) => {
            console.log("Socket received encrypted message", msg);

            // 🆕 修正（主要的 bug）：伺服器不會發送 message_sent，
            //    「自己傳的訊息成功了沒」唯一的依據就是伺服器回傳給自己的這個 receive_message。
            //    所以一收到就先標記「✓ 送出」，不能被後面的「已過期判斷 / 解密 / 動畫」擋掉。
            if (msg.sender_id === user.id) {
                setMessages(prev => applyMessageSent(prev, msg));
            }

            if (msg.ciphertext && pendingDeleteCiphertextsRef.current.has(msg.ciphertext)) {
                pendingDeleteCiphertextsRef.current.delete(msg.ciphertext);
                markMessagesAsExpired([msg]);
                return;
            }

            if (isMessageExpiredRecord(msg)) {
                return;
            }

            const isSentByMe = msg.sender_id === user.id;
            const keyToDecrypt = isSentByMe ? msg.encrypted_key_sender : msg.encrypted_key_receiver;
            const targetChatId = isSentByMe ? msg.receiver_id : msg.sender_id;

            if (visualizerRef.current && !isSentByMe) {   // 🔧 原本是 visualizerEnabled
                setLatestVisualData({
                    plaintext: '...',
                    aesKeyHex: '...',
                    aesIvHex: msg.aes_iv.substring(0, 16) + '...',
                    encryptedKeyReceiverBase64: keyToDecrypt.substring(0, 20) + '...',
                    ciphertextBase64: msg.ciphertext.substring(0, 20) + '...'
                });

                setActiveVisualStep(3);
                await new Promise(r => setTimeout(r, 700));
                setActiveVisualStep(4);
                await new Promise(r => setTimeout(r, 700));
                setActiveVisualStep(5);
                await new Promise(r => setTimeout(r, 700));
            }

            try {
                const decResult = await decryptMessage(
                    msg.ciphertext,
                    msg.aes_iv,
                    keyToDecrypt,
                    privateKey
                );

                const effectiveDestructSec = typeof msg.duration === 'number' ? msg.duration : 60;
                const expireAtTime = effectiveDestructSec > 0 ? Date.now() + (effectiveDestructSec * 1000) : null;

                const newMsg = {
                    ...msg,
                    plaintext: decResult.plaintext,
                    debug: decResult.debug,
                    isDecryptionError: false,
                    expireAt: expireAtTime,
                    duration: effectiveDestructSec
                };

                if (visualizerRef.current && !isSentByMe) {   // 🔧 原本是 visualizerEnabled
                    setLatestVisualData({
                        plaintext: decResult.plaintext,
                        aesKeyHex: decResult.debug.rawAesKeyHex,
                        aesIvHex: decResult.debug.aesIvHex,
                        encryptedKeyReceiverBase64: keyToDecrypt,
                        ciphertextBase64: msg.ciphertext
                    });
                }

                setMessages(prev => {
                    const chatHistory = prev[targetChatId] || [];
                    // 🆕 「傳送中」與「傳送失敗」的暫存訊息都要能被伺服器回傳的訊息取代（遲到的確認也算成功）
                    const tempIndex = chatHistory.findIndex(m => m.isTemp && m.ciphertext === msg.ciphertext);

                    if (tempIndex !== -1) {
                        const prevTemp = chatHistory[tempIndex];
                        const updatedList = [...chatHistory];
                        updatedList[tempIndex] = {
                            ...newMsg,
                            status: 'sent',           // 🆕 伺服器已回傳 → 已送出
                            isTemp: false,            // 🆕
                            expireAt: prevTemp.expireAt ?? newMsg.expireAt,
                            duration: prevTemp.duration ?? newMsg.duration
                        };
                        return {
                            ...prev,
                            [targetChatId]: updatedList
                        };
                    }

                    const exists = chatHistory.some(m =>
                        (msg.id && m.id === msg.id) ||
                        (m.ciphertext === msg.ciphertext)
                    );
                    if (exists) return prev;

                    return {
                        ...prev,
                        [targetChatId]: [...chatHistory, newMsg]
                    };
                });

                // 🔧 修正：正在看這個對話時收到新訊息，立刻回報已讀
                if (!isSentByMe && activeContactRef.current?.id === targetChatId) {
                    socketRef.current?.emit('mark_read', { sender_id: targetChatId });
                }
            } catch (err) {
                console.error("Failed to decrypt incoming message", err);
                const errorMsg = {
                    ...msg,
                    plaintext: "[🔒 訊息解密失敗：無效的私鑰或金鑰損毀]",
                    isDecryptionError: true
                };
                setMessages(prev => {
                    const chatHistory = prev[targetChatId] || [];
                    const exists = chatHistory.some(m =>
                        (msg.id && m.id === msg.id) ||
                        (m.ciphertext === msg.ciphertext)
                    );
                    if (exists) return prev;

                    return {
                        ...prev,
                        [targetChatId]: [...chatHistory, errorMsg]
                    };
                });
            } finally {
                if (!isSentByMe) {
                    setActiveVisualStep(null);
                }
            }
        });

        // 🆕 伺服器確認「訊息已存入」→ 「⏳ 傳送中」變成「✓ 送出」
        socketRef.current.on('message_sent', (msg) => {
            console.log("Message saved and sync complete", msg);
            setMessages(prev => applyMessageSent(prev, msg));
        });

        // 🆕 伺服器回報錯誤 → 「✗ 傳送失敗」
        socketRef.current.on('error', (data) => {
            console.error("Socket error event", data);
            setMessages(prev => applyMessageFailed(prev, data));
        });

        // 🆕 連線被切斷（例如封包太大被伺服器踢掉）→ 不用等 10 秒，直接顯示「傳送失敗」
        socketRef.current.on('disconnect', (reason) => {
            console.warn("Socket disconnected:", reason);
            setMessages(prev => applyAllSendingFailed(prev));
        });

        socketRef.current.on('messages_read', (data) => {
            const readerId = data.reader_id;
            // 🆕 伺服器現在會帶 message_ids：只有這幾則才是「這次被讀」的；沒帶就沿用舊行為
            const readIds = Array.isArray(data.message_ids) ? new Set(data.message_ids) : null;
            setMessages(prev => {
                const contactChat = prev[readerId] || [];
                const updatedList = contactChat.map(msg => {
                    // 🔧 修正：還在傳送中 / 傳送失敗的訊息對方不可能讀過，不能標成已讀
                    if (msg.sender_id === user.id && msg.status !== 'sending' && msg.status !== 'failed') {
                        if (readIds === null || readIds.has(msg.id)) {
                            return { ...msg, is_read: true };
                        }
                    }
                    return msg;
                });
                return {
                    ...prev,
                    [readerId]: updatedList
                };
            });
        });

        return () => {
            if (socketRef.current) {
                socketRef.current.emit('leave', { user_id: user.id });
                socketRef.current.disconnect();
            }
        };
    }, [privateKey, user.id, token, isMessageExpiredRecord, markMessagesAsExpired]);   // 🔧 原本多了 visualizerEnabled

    // 4. Auto-remove expired messages & delete from database
    //    🔧 修正：原本在 setMessages 的 updater 裡呼叫 markMessagesAsExpired（有副作用）。
    //    updater 必須是純函式，開發模式 (StrictMode) 會執行兩次，造成重複刪除請求。
    useEffect(() => {
        const interval = setInterval(() => {
            const now = Date.now();
            const expired = [];
            Object.values(messagesRef.current).forEach((list) => {
                list.forEach((msg) => {
                    if (msg.expireAt && now >= msg.expireAt) expired.push(msg);
                });
            });
            if (expired.length === 0) return;

            markMessagesAsExpired(expired);   // 副作用放在 updater 外面

            setMessages(prev => {
                let hasChanges = false;
                const next = {};
                Object.keys(prev).forEach((contactId) => {
                    const valid = prev[contactId].filter(msg => !(msg.expireAt && now >= msg.expireAt));
                    if (valid.length !== prev[contactId].length) hasChanges = true;
                    next[contactId] = valid;
                });
                return hasChanges ? next : prev;
            });
        }, 1000);

        return () => clearInterval(interval);
    }, [markMessagesAsExpired]);

    useEffect(() => {
        scrollToBottom();
    }, [messages, activeContact]);

    const sendEncryptedContent = async (plaintextToSend) => {
        if (!plaintextToSend.trim() || !activeContact) return;
        const selectedDuration = destructTime;

        try {
            if (visualizerEnabled) {
                setLatestVisualData({
                    plaintext: plaintextToSend.substring(0, 30) + '...',
                    aesKeyHex: '產生對稱加密金鑰中...',
                    aesIvHex: '產生初始化向量中...',
                    encryptedKeyReceiverBase64: '等待加密...',
                    ciphertextBase64: '等待加密...'
                });

                setActiveVisualStep(0);
                await new Promise(r => setTimeout(r, 600));
            }

            const encResult = await encryptMessage(
                plaintextToSend,
                activeContact.rsa_public_key,
                user.rsa_public_key
            );

            if (visualizerEnabled) {
                setLatestVisualData({
                    plaintext: plaintextToSend.substring(0, 30) + '...',
                    aesKeyHex: encResult.debug.rawAesKeyHex,
                    aesIvHex: encResult.debug.aesIvHex,
                    encryptedKeyReceiverBase64: encResult.payload.encrypted_key_receiver,
                    ciphertextBase64: encResult.payload.ciphertext
                });

                setActiveVisualStep(1);
                await new Promise(r => setTimeout(r, 600));

                setActiveVisualStep(2);
                await new Promise(r => setTimeout(r, 600));

                setActiveVisualStep(3);
                await new Promise(r => setTimeout(r, 400));
            }

            const expireAtTime = selectedDuration > 0 ? Date.now() + (selectedDuration * 1000) : null;
            const tempId = `temp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
            const socket = socketRef.current;
            const isConnected = !!socket && socket.connected;

            // 🆕 訊息先以「傳送中」狀態放進畫面；若連線已中斷則直接標成失敗
            const tempLocalMsg = {
                id: tempId,
                clientTempId: tempId,
                isTemp: true,
                status: isConnected ? 'sending' : 'failed',   // 🆕
                sender_id: user.id,
                receiver_id: activeContact.id,
                ciphertext: encResult.payload.ciphertext,
                aes_iv: encResult.payload.aes_iv,
                encrypted_key_sender: encResult.payload.encrypted_key_sender,
                encrypted_key_receiver: encResult.payload.encrypted_key_receiver,
                plaintext: plaintextToSend,
                debug: encResult.debug,
                timestamp: Date.now(),
                expireAt: isConnected ? expireAtTime : null,   // 失敗的訊息不倒數銷毀
                duration: selectedDuration,
                is_read: false
            };

            setMessages(prev => {
                const chatHistory = prev[activeContact.id] || [];
                return {
                    ...prev,
                    [activeContact.id]: [...chatHistory, tempLocalMsg]
                };
            });

            if (!isConnected) {
                console.error("Socket not connected, message marked as failed");
                return;
            }

            const socketPayload = {
                sender_id: user.id,
                receiver_id: activeContact.id,
                ciphertext: encResult.payload.ciphertext,
                aes_iv: encResult.payload.aes_iv,
                encrypted_key_sender: encResult.payload.encrypted_key_sender,
                encrypted_key_receiver: encResult.payload.encrypted_key_receiver,
                duration: selectedDuration,
                clientTempId: tempId   // 🆕 讓伺服器的 message_sent / error 能帶回這個 ID（沒帶也可以，會用 ciphertext 比對）
            };

            socket.emit('send_message', socketPayload);

            // 🆕 啟動逾時計時器：時間到了還是「傳送中」就改成「傳送失敗」
            const timerId = setTimeout(() => {
                sendTimersRef.current.delete(tempId);
                setMessages(prev => applyMessageFailed(prev, { clientTempId: tempId }));
            }, SEND_TIMEOUT_MS);
            sendTimersRef.current.set(tempId, timerId);
        } catch (err) {
            console.error("Encryption and send failed", err);
        } finally {
            setActiveVisualStep(null);
        }
    };

    const handleSendMessage = async (e) => {
        e.preventDefault();
        if (!inputMessage.trim()) return;
        const text = inputMessage;
        setInputMessage('');
        await sendEncryptedContent(text);
    };

    const currentChatMessages = activeContact ? (messages[activeContact.id] || []) : [];

    return (
        <div className="glass-panel chat-app-container animated-item">
            <div className="sidebar">
                <div className="sidebar-header">
                    <div className="user-profile">
                        <div className="avatar">
                            {user.username.substring(0, 2)}
                        </div>
                        <div>
                            <div className="username-tag">{user.username}</div>
                            <span style={{ fontSize: '12px', color: '#10b981', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                <span style={{ width: '8px', height: '8px', borderRadius: '50%', background: '#10b981', display: 'inline-block' }}></span>
                                加密連線中
                            </span>
                        </div>
                    </div>

                    <div className="visualizer-switch-container" style={{ marginTop: '6px' }}>
                        <input
                            type="checkbox"
                            className="switch-input"
                            id="visualizer-toggle"
                            checked={visualizerEnabled}
                            onChange={(e) => setVisualizerEnabled(e.target.checked)}
                        />
                        <label htmlFor="visualizer-toggle" className="switch-label">
                            視覺化面板 {visualizerEnabled ? '開' : '關'}
                        </label>
                    </div>

                    <div style={{ marginTop: '10px', fontSize: '12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', color: '#94a3b8' }}>
                        <span>🔥 訊息銷毀時間:</span>
                        <select
                            value={destructTime}
                            onChange={(e) => setDestructTime(Number(e.target.value))}
                            style={{ background: '#1e293b', color: '#fff', border: '1px solid #334155', borderRadius: '4px', padding: '2px 6px', fontSize: '12px' }}
                        >
                            <option value={0}>永不銷毀</option>
                            <option value={30}>30 秒</option>
                            <option value={60}>60 秒</option>
                            <option value={300}>300 秒</option>
                            <option value={86400}>1天</option>
                        </select>
                    </div>
                </div>

                <div style={{ padding: '10px 16px', borderBottom: '1px solid rgba(255, 255, 255, 0.08)' }}>
                    <input
                        type="text"
                        placeholder="輸入使用者名稱加好友..."
                        id="friend-input"
                        style={{ width: '100%', padding: '6px', borderRadius: '4px', background: '#1e293b', border: '1px solid #334155', color: '#fff' }}
                    />
                    <button
                        className="btn-primary"
                        style={{ width: '100%', marginTop: '6px', padding: '6px', fontSize: '12px' }}
                        onClick={async () => {
                            const username = document.getElementById('friend-input').value;
                            if (!username) return;
                            const res = await fetch(`${API_BASE_URL}/api/friends/add`, {
                                method: 'POST',
                                headers: {
                                    'Content-Type': 'application/json',
                                    'Authorization': `Bearer ${token}`,
                                    'ngrok-skip-browser-warning': 'true'
                                },
                                body: JSON.stringify({ username })
                            });
                            if (res.ok) {
                                alert('加好友成功！');
                                window.location.reload();
                            } else {
                                const err = await res.json();
                                alert(err.error || '加好友失敗');
                            }
                        }}
                    >
                        加好友
                    </button>
                </div>

                <div className="contact-list">
                    <p style={{ margin: '0 0 8px 12px', fontSize: '11px', color: '#64748b', fontWeight: 'bold', textTransform: 'uppercase' }}>
                        聯絡人列表
                    </p>
                    {contacts.length > 0 ? (
                        contacts.map(c => (
                            <div
                                key={c.id}
                                className={`contact-item ${activeContact?.id === c.id ? 'active' : ''}`}
                                onClick={() => setActiveContact(c)}
                            >
                                <div className="avatar" style={{ background: 'linear-gradient(135deg, #10b981, #3b82f6)' }}>
                                    {c.username.substring(0, 2)}
                                </div>
                                <div style={{ flex: 1 }}>
                                    <div style={{ fontWeight: '600', fontSize: '15px' }}>{c.username}</div>
                                    <span style={{ fontSize: '11px', color: '#64748b', fontFamily: 'monospace' }}>
                                        Key: {c.rsa_public_key.substring(0, 12)}...
                                    </span>
                                </div>
                            </div>
                        ))
                    ) : (
                        <p style={{ textAlign: 'center', color: '#475569', fontSize: '13px', padding: '20px' }}>
                            沒有其他可用的使用者
                        </p>
                    )}
                </div>

                <div style={{ padding: '16px', borderTop: '1px solid rgba(255, 255, 255, 0.08)' }}>
                    <button
                        className="btn-primary"
                        onClick={onLogout}
                        style={{ width: '100%', padding: '10px', background: 'rgba(239, 68, 68, 0.15)', color: '#f87171', border: '1px solid rgba(239, 68, 68, 0.2)', boxShadow: 'none' }}
                    >
                        登出帳號
                    </button>
                </div>
            </div>

            <div className="main-chat-area">
                {activeContact ? (
                    <>
                        <div className="chat-header">
                            <div className="chat-partner-info">
                                <div className="avatar" style={{ background: 'linear-gradient(135deg, #a855f7, #6366f1)' }}>
                                    {activeContact.username.substring(0, 2)}
                                </div>
                                <div>
                                    <div className="chat-partner-name">{activeContact.username}</div>
                                    <span style={{ fontSize: '12px', color: '#64748b' }}>
                                        端對端加密 (RSA-2048 / AES-256)
                                    </span>
                                </div>
                            </div>
                        </div>

                        <div className="messages-viewport">
                            {currentChatMessages.map((msg, index) => {
                                const isSentByMe = msg.sender_id === user.id;
                                const rowKey = msg.clientTempId || msg.id || index;   // 🔧 暫存 id 換成真實 id 時，key 不能跟著變
                                const isExpanded = expandedCryptoMsgId === rowKey;
                                const sendStatus = isSentByMe ? getSendStatusDisplay(msg) : null;   // 🆕

                                return (
                                    <div key={rowKey} className={`message-row ${isSentByMe ? 'sent' : 'received'}`}>
                                        <div className="message-bubble">
                                            {msg.plaintext && msg.plaintext.startsWith('<file name=') ? (() => {
                                                const match = msg.plaintext.match(/name="([^"]+)" data="([^"]+)"/);
                                                if (match) {
                                                    const fileName = match[1];
                                                    const fileData = match[2];
                                                    const isImage = /\.(jpg|jpeg|png|gif|webp)$/i.test(fileName);

                                                    // 🔧 安全：對方可以傳 data="javascript:..."，點下載連結就會執行，所以只接受 data: URL
                                                    if (!isSafeDataUrl(fileData)) {
                                                        return '[⚠️ 已擋下不安全的檔案內容]';
                                                    }

                                                    return isImage ? (
                                                        <div>
                                                            <img src={fileData} alt={fileName} style={{ maxWidth: '200px', borderRadius: '8px', display: 'block', marginBottom: '4px' }} />
                                                            <span style={{ fontSize: '11px', opacity: 0.8 }}>📷 {fileName}</span>
                                                        </div>
                                                    ) : (
                                                        <div>
                                                            <a href={fileData} download={fileName} style={{ color: '#93c5fd', textDecoration: 'underline', display: 'block' }}>
                                                                📎 下載檔案: {fileName}
                                                            </a>
                                                        </div>
                                                    );
                                                }
                                                return msg.plaintext;
                                            })() : (
                                                msg.plaintext
                                            )}
                                        </div>

                                        <div className="message-meta">
                                            <span>{formatTimestampToTime(msg.timestamp)}</span>

                                            {/* 🆕 傳送狀態：⏳ 傳送中 → ✓ 送出 → ✓✓ 已讀，或 ✗ 傳送失敗 */}
                                            {sendStatus && (
                                                <span style={{ fontSize: '10px', color: sendStatus.color, marginLeft: '6px', fontWeight: 'bold' }}>
                                                    {sendStatus.label}
                                                </span>
                                            )}

                                            {msg.expireAt && (
                                                <span style={{ fontSize: '10px', color: '#f87171', marginLeft: '6px', fontWeight: 'bold' }}>
                                                    🔥 {Math.max(0, Math.ceil((msg.expireAt - Date.now()) / 1000))}s
                                                </span>
                                            )}

                                            {visualizerEnabled && msg.debug && (
                                                <span
                                                    style={{ color: '#818cf8', cursor: 'pointer', fontWeight: 'bold', marginLeft: '6px' }}
                                                    onClick={() => setExpandedCryptoMsgId(isExpanded ? null : rowKey)}
                                                >
                                                    {isExpanded ? '▲ 隱藏密碼細節' : '▼ 🔐 查看密碼細節'}
                                                </span>
                                            )}
                                        </div>

                                        {isExpanded && msg.debug && (
                                            <div className="visualizer-card">
                                                <div className="visualizer-header">
                                                    🔒 E2EE 封包數值檢視
                                                </div>
                                                <div className="crypto-val-box">
                                                    <span className="crypto-title">AES 對稱金鑰 (Key Hex)</span>
                                                    <div className="crypto-value">{msg.debug.rawAesKeyHex}</div>
                                                </div>
                                                <div className="crypto-val-box">
                                                    <span className="crypto-title">初始化向量 (IV Hex)</span>
                                                    <div className="crypto-value">{msg.debug.aesIvHex}</div>
                                                </div>
                                                <div className="crypto-val-box">
                                                    <span className="crypto-title">加密後的金鑰包 (RSA Encrypted AES Key)</span>
                                                    <div className="crypto-value" style={{ fontSize: '9px' }}>
                                                        {isSentByMe ? msg.encrypted_key_sender : msg.encrypted_key_receiver}
                                                    </div>
                                                </div>
                                                <div className="crypto-val-box">
                                                    <span className="crypto-title">訊息密文 (Ciphertext Base64)</span>
                                                    <div className="crypto-value" style={{ fontSize: '9px' }}>{msg.ciphertext}</div>
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                            <div ref={messagesEndRef} />
                        </div>

                        <form onSubmit={handleSendMessage} className="chat-input-area" style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                            <input
                                type="file"
                                id="file-input"
                                style={{ display: 'none' }}
                                onChange={async (e) => {
                                    const file = e.target.files[0];
                                    e.target.value = '';   // 🔧 重置，否則連續選同一個檔案不會再觸發 onChange
                                    if (!file || !activeContact) return;

                                    if (file.size > 2 * 1024 * 1024) {
                                        alert('檔案大小不能超過 2MB');
                                        return;
                                    }

                                    const reader = new FileReader();
                                    reader.onload = async () => {
                                        const fileBase64 = reader.result;
                                        // 🔧 檔名含雙引號會破壞解析，整串 base64 會直接顯示在對話框裡
                                        const safeName = file.name.replace(/["<>\r\n]/g, '_');
                                        const fileTag = `<file name="${safeName}" data="${fileBase64}">`;
                                        await sendEncryptedContent(fileTag);
                                    };
                                    reader.readAsDataURL(file);
                                }}
                            />

                            <button
                                type="button"
                                onClick={() => document.getElementById('file-input').click()}
                                style={{ background: 'transparent', border: 'none', color: '#818cf8', cursor: 'pointer', fontSize: '20px' }}
                                title="上傳圖片或檔案"
                            >
                                📎
                            </button>

                            <input
                                type="text"
                                className="chat-input-field"
                                placeholder={`向 ${activeContact.username} 發送端對端加密安全訊息...`}
                                value={inputMessage}
                                onChange={(e) => setInputMessage(e.target.value)}
                                disabled={activeVisualStep !== null}
                                style={{ flex: 1 }}
                            />
                            <button
                                type="submit"
                                className="btn-send"
                                disabled={activeVisualStep !== null || !inputMessage.trim()}
                            >
                                Send
                            </button>
                        </form>
                    </>
                ) : (
                    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: '#475569' }}>
                        <div style={{ fontSize: '64px', marginBottom: '16px' }}>💬</div>
                        <h3>請選擇聯絡人開始進行端對端安全通訊</h3>
                        <p style={{ fontSize: '13px' }}>所有聊天內容皆在瀏覽器端使用 AES 加密後送出，伺服器無法查看明文。</p>
                    </div>
                )}
            </div>

            {visualizerEnabled && (
                <SecurityVisualizer
                    activeStep={activeVisualStep}
                    visualData={latestVisualData}
                />
            )}

            <DesktopPet securityStatus={activeVisualStep !== null ? 'decrypt_error' : 'secure'} />
        </div>
    );
}