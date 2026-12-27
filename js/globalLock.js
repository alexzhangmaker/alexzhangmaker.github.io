/**
 * Global Distributed Write Lock Manager (Single-Writer, Multiple-Reader)
 * Uses Firebase Realtime Database (/PortalLock) with:
 * - Atomic CAS transactions for acquiring lock
 * - onDisconnect().remove() for crash / tab-close auto-release
 * - Heartbeat lease renewal (TTL) + idle auto-release
 * - Force takeover support for multi-device convenience
 */
(function () {
    const LOCK_PATH = 'PortalLock';
    const LEASE_TTL_MS = 5 * 60 * 1000;        // 租约有效期：5 分钟
    const HEARTBEAT_INTERVAL_MS = 60 * 1000;   // 心跳续期间隔：60 秒
    const IDLE_TIMEOUT_MS = 15 * 60 * 1000;    // 无操作自动释放：15 分钟

    const STORAGE_CLIENT_ID = 'sentry_global_lock_client_id';
    const STORAGE_DEVICE_NAME = 'sentry_global_lock_device_name';

    function generateUUID() {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return crypto.randomUUID();
        }
        return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    }

    function detectDeviceLabel() {
        const ua = navigator.userAgent || '';
        let os = 'Unknown OS';
        if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
        else if (/Windows/i.test(ua)) os = 'Windows';
        else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
        else if (/Android/i.test(ua)) os = 'Android';
        else if (/Linux/i.test(ua)) os = 'Linux';

        let browser = 'Browser';
        if (/Edg\//i.test(ua)) browser = 'Edge';
        else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) browser = 'Chrome';
        else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';
        else if (/Firefox\//i.test(ua)) browser = 'Firefox';

        return `${os} · ${browser}`;
    }

    function getOrCreateClientId() {
        try {
            let cid = localStorage.getItem(STORAGE_CLIENT_ID);
            if (!cid) {
                cid = 'dev-' + generateUUID();
                localStorage.setItem(STORAGE_CLIENT_ID, cid);
            }
            return cid;
        } catch (e) {
            return 'dev-' + generateUUID();
        }
    }

    function getOrCreateDeviceName() {
        try {
            const saved = localStorage.getItem(STORAGE_DEVICE_NAME);
            if (saved && saved.trim()) return saved.trim();
        } catch (e) {}
        return detectDeviceLabel();
    }

    function showToast(message, type = 'info') {
        if (typeof document === 'undefined' || !document.body) return;

        let container = document.getElementById('sentry-toast-container');
        if (!container) {
            container = document.createElement('div');
            container.id = 'sentry-toast-container';
            container.style.cssText = `
                position: fixed;
                top: 64px;
                right: 20px;
                z-index: 99999;
                display: flex;
                flex-direction: column;
                gap: 8px;
                pointer-events: none;
            `;
            document.body.appendChild(container);
        }

        const colorMap = {
            success: { bg: '#ecfdf5', border: '#10b981', text: '#065f46', icon: '🔓' },
            warning: { bg: '#fffbeb', border: '#f59e0b', text: '#92400e', icon: '🔒' },
            error:   { bg: '#fef2f2', border: '#ef4444', text: '#991b1b', icon: '⚠️' },
            info:    { bg: '#eef2ff', border: '#6366f1', text: '#3730a3', icon: 'ℹ️' }
        };
        const style = colorMap[type] || colorMap.info;

        const toast = document.createElement('div');
        toast.style.cssText = `
            pointer-events: auto;
            background: ${style.bg};
            border: 1px solid ${style.border};
            color: ${style.text};
            padding: 10px 14px;
            border-radius: 10px;
            font-size: 13px;
            font-weight: 600;
            box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.12);
            display: flex;
            align-items: center;
            gap: 8px;
            max-width: 340px;
            opacity: 0;
            transform: translateY(-6px);
            transition: opacity 0.2s ease, transform 0.2s ease;
        `;
        toast.innerHTML = `<span>${style.icon}</span><span>${message}</span>`;
        container.appendChild(toast);

        requestAnimationFrame(() => {
            toast.style.opacity = '1';
            toast.style.transform = 'translateY(0)';
        });

        setTimeout(() => {
            toast.style.opacity = '0';
            toast.style.transform = 'translateY(-6px)';
            setTimeout(() => toast.remove(), 220);
        }, 3200);
    }

    class GlobalLockManager {
        constructor() {
            this.db = null;
            this.lockRef = null;
            this.connectedRef = null;

            this.clientId = getOrCreateClientId();
            this.sessionId = 'sess-' + generateUUID();
            this.deviceName = getOrCreateDeviceName();

            this.currentLock = null;
            this.isConnected = typeof navigator !== 'undefined' ? navigator.onLine : true;
            this.isFirebaseConnected = false;
            this.isInitialized = false;
            this.isReleasingIntentional = false;
            this.wasHeldByMe = false;

            this.heartbeatTimer = null;
            this.expiryCheckTimer = null;
            this.disconnectGraceTimer = null;
            this.lastActivityAt = Date.now();
        }

        isBrowserOffline() {
            return typeof navigator !== 'undefined' && navigator.onLine === false;
        }

        ensureInitialized() {
            if (this.lockRef) return true;
            if (typeof firebase !== 'undefined' && firebase.apps && firebase.apps.length && firebase.database) {
                this.init(firebase.database());
                return Boolean(this.lockRef);
            }
            return false;
        }

        init(databaseInstance) {
            if (this.isInitialized || !databaseInstance) return;
            this.db = databaseInstance;
            this.lockRef = this.db.ref(LOCK_PATH);
            this.connectedRef = this.db.ref('.info/connected');
            this.isInitialized = true;
            this.isConnected = !this.isBrowserOffline();

            console.log('[GlobalLock] 初始化完成, sessionId =', this.sessionId);

            // 监听 Firebase RTDB 实时连接状态：
            // 不把 .info/connected 的初始/瞬时 false 判定为离线阻塞抢锁，
            // 仅在持锁状态下断连超过宽限期（5秒）时自动降级为只读，防止脑裂。
            this.connectedRef.on('value', (snap) => {
                const connected = snap.val() === true;
                this.isFirebaseConnected = connected;
                console.log('[GlobalLock] Firebase .info/connected =', connected);

                if (connected) {
                    if (this.disconnectGraceTimer) {
                        clearTimeout(this.disconnectGraceTimer);
                        this.disconnectGraceTimer = null;
                    }
                    this.isConnected = true;
                    this.emitStateChange();
                } else if (this.wasHeldByMe && !this.disconnectGraceTimer) {
                    this.disconnectGraceTimer = setTimeout(() => {
                        this.disconnectGraceTimer = null;
                        if (!this.isFirebaseConnected && this.wasHeldByMe) {
                            this.stopHeartbeat();
                            this.wasHeldByMe = false;
                            showToast('与云端连接断开，已自动切换为只读模式', 'warning');
                            window.dispatchEvent(new CustomEvent('globalLockLost', {
                                detail: { reason: 'disconnected' }
                            }));
                            this.emitStateChange();
                        }
                    }, 5000);
                }
            });

            // 监听全局锁节点变化
            this.lockRef.on('value', (snap) => {
                const lockData = snap.val();
                this.handleRemoteLockSnapshot(lockData);
            }, (err) => {
                console.error('[GlobalLock] 监听锁状态失败:', err);
            });

            // 定期检查锁是否自然过期（防止他人锁过期后无 RTDB 事件触发 UI 刷新）
            this.expiryCheckTimer = setInterval(() => {
                if (this.currentLock && this.currentLock.expiresAt <= Date.now()) {
                    this.emitStateChange();
                }
                // 如果本机持锁且长时间无操作，自动释放锁
                if (this.isHeldByMe() && (Date.now() - this.lastActivityAt > IDLE_TIMEOUT_MS)) {
                    showToast('长时间未操作，已自动保存并释放编辑锁', 'info');
                    this.releaseLock({
                        beforeRelease: typeof window.flushPendingSyncBeforeUnlock === 'function'
                            ? window.flushPendingSyncBeforeUnlock
                            : null
                    });
                }
            }, 15000);

            // 记录用户操作时间（用于无操作自动解锁）
            const markActivity = () => {
                this.lastActivityAt = Date.now();
            };
            ['mousedown', 'keydown', 'touchstart'].forEach((evt) => {
                window.addEventListener(evt, markActivity, { passive: true });
            });

            // 页面卸载时尽力主动释放锁（onDisconnect 作为兜底）
            window.addEventListener('pagehide', () => {
                if (this.isHeldByMe() && this.lockRef) {
                    try {
                        this.lockRef.remove();
                    } catch (e) {}
                }
            });

            window.addEventListener('offline', () => {
                this.isConnected = false;
                this.isFirebaseConnected = false;
                if (this.wasHeldByMe) {
                    this.stopHeartbeat();
                    this.wasHeldByMe = false;
                    window.dispatchEvent(new CustomEvent('globalLockLost', {
                        detail: { reason: 'offline' }
                    }));
                }
                this.emitStateChange();
            });

            window.addEventListener('online', () => {
                this.isConnected = true;
                if (this.db && typeof this.db.goOnline === 'function') {
                    try { this.db.goOnline(); } catch (e) {}
                }
                this.emitStateChange();
            });

            this.emitStateChange();
        }

        handleRemoteLockSnapshot(lockData) {
            const prevHeldByMe = this.wasHeldByMe;
            this.currentLock = lockData || null;

            const nowHeldByMe = this.isHeldByMe();
            this.wasHeldByMe = nowHeldByMe;

            if (prevHeldByMe && !nowHeldByMe) {
                this.stopHeartbeat();
                if (!this.isReleasingIntentional) {
                    const taker = (lockData && lockData.holderDevice) ? lockData.holderDevice : '其他设备';
                    const reason = (lockData && lockData.sessionId !== this.sessionId)
                        ? `编辑锁已被「${taker}」接管，当前已切换为只读模式`
                        : '编辑锁已过期或被释放，当前已切换为只读模式';
                    showToast(reason, 'warning');
                    window.dispatchEvent(new CustomEvent('globalLockLost', {
                        detail: { reason: 'taken_over', lock: lockData }
                    }));
                }
            }

            if (nowHeldByMe && !this.heartbeatTimer) {
                this.startHeartbeat();
            }

            this.isReleasingIntentional = false;
            this.emitStateChange();
        }

        isLockValid(lock = this.currentLock) {
            return Boolean(lock && lock.sessionId && lock.expiresAt && lock.expiresAt > Date.now());
        }

        isHeldByMe() {
            return this.isConnected && this.isLockValid() && this.currentLock.sessionId === this.sessionId;
        }

        isHeldByOther() {
            return this.isLockValid() && this.currentLock.sessionId !== this.sessionId;
        }

        canEdit() {
            return this.isHeldByMe();
        }

        getFencingToken() {
            return (this.currentLock && this.isHeldByMe()) ? (this.currentLock.fencingToken || 0) : 0;
        }

        getLockInfo() {
            const offline = this.isBrowserOffline();
            this.isConnected = !offline;

            let mode = 'readonly_free';
            if (offline) {
                mode = 'offline';
            } else if (this.isHeldByMe()) {
                mode = 'editing';
            } else if (this.isHeldByOther()) {
                mode = 'readonly_locked';
            }

            return {
                mode,
                canEdit: this.canEdit(),
                isConnected: this.isConnected,
                lock: this.isLockValid() ? this.currentLock : null,
                myClientId: this.clientId,
                mySessionId: this.sessionId,
                myDeviceName: this.deviceName,
                fencingToken: this.getFencingToken()
            };
        }

        setDeviceName(newName) {
            if (!newName || !newName.trim()) return;
            this.deviceName = newName.trim();
            try {
                localStorage.setItem(STORAGE_DEVICE_NAME, this.deviceName);
            } catch (e) {}

            if (this.isHeldByMe() && this.lockRef) {
                this.lockRef.child('holderDevice').set(this.deviceName).catch(() => {});
            }
            this.emitStateChange();
        }

        withTimeout(promise, ms = 12000) {
            return Promise.race([
                promise,
                new Promise((_, reject) =>
                    setTimeout(() => reject(new Error('连接云端超时，请检查网络后重试')), ms)
                )
            ]);
        }

        async acquireLock() {
            if (this.isBrowserOffline()) {
                showToast('当前处于离线状态，无法获取云端全局编辑锁', 'error');
                return { ok: false, reason: 'offline' };
            }
            if (!this.ensureInitialized()) {
                showToast('云端数据库尚未初始化，请稍后重试', 'error');
                return { ok: false, reason: 'not_initialized' };
            }

            if (this.db && typeof this.db.goOnline === 'function') {
                try { this.db.goOnline(); } catch (e) {}
            }

            const now = Date.now();
            this.lastActivityAt = now;
            console.log('[GlobalLock] 正在向 Firebase 请求全局编辑锁...');

            try {
                const result = await this.withTimeout(this.lockRef.transaction((current) => {
                    const isExpired = !current || !current.expiresAt || current.expiresAt <= now;
                    const isMine = current && current.sessionId === this.sessionId;

                    if (isExpired || isMine) {
                        const prevToken = (current && typeof current.fencingToken === 'number') ? current.fencingToken : 0;
                        return {
                            holderClientId: this.clientId,
                            sessionId: this.sessionId,
                            holderDevice: this.deviceName,
                            lockedAt: isMine && current.lockedAt ? current.lockedAt : now,
                            lastHeartbeat: now,
                            expiresAt: now + LEASE_TTL_MS,
                            fencingToken: isMine ? prevToken : prevToken + 1
                        };
                    }
                    // 已被其他活跃客户端持有，中止事务
                    return;
                }));

                this.isFirebaseConnected = true;
                this.isConnected = true;

                if (result.committed) {
                    const lockVal = result.snapshot.val();
                    this.currentLock = lockVal;
                    this.wasHeldByMe = true;
                    await this.lockRef.onDisconnect().remove();
                    this.startHeartbeat();
                    this.emitStateChange();
                    console.log('[GlobalLock] 获取全局编辑锁成功:', lockVal);
                    return { ok: true, lock: lockVal };
                } else {
                    const holder = result.snapshot.val();
                    this.currentLock = holder;
                    this.emitStateChange();
                    console.log('[GlobalLock] 锁已被其他设备占用:', holder);
                    return { ok: false, reason: 'locked_by_other', holder };
                }
            } catch (err) {
                console.error('[GlobalLock] 获取锁失败:', err);
                showToast('获取编辑锁失败: ' + err.message, 'error');
                return { ok: false, reason: 'error', error: err };
            }
        }

        async forceTakeover() {
            if (this.isBrowserOffline()) {
                showToast('当前处于离线状态，无法强制接管编辑锁', 'error');
                return { ok: false, reason: 'offline' };
            }
            if (!this.ensureInitialized()) {
                showToast('云端数据库尚未初始化，请稍后重试', 'error');
                return { ok: false, reason: 'not_initialized' };
            }

            if (this.db && typeof this.db.goOnline === 'function') {
                try { this.db.goOnline(); } catch (e) {}
            }

            const now = Date.now();
            this.lastActivityAt = now;
            console.log('[GlobalLock] 正在向 Firebase 请求强制接管全局编辑锁...');

            try {
                const result = await this.withTimeout(this.lockRef.transaction((current) => {
                    const prevToken = (current && typeof current.fencingToken === 'number') ? current.fencingToken : 0;
                    return {
                        holderClientId: this.clientId,
                        sessionId: this.sessionId,
                        holderDevice: this.deviceName,
                        lockedAt: now,
                        lastHeartbeat: now,
                        expiresAt: now + LEASE_TTL_MS,
                        fencingToken: prevToken + 1
                    };
                }));

                this.isFirebaseConnected = true;
                this.isConnected = true;

                if (result.committed) {
                    const lockVal = result.snapshot.val();
                    this.currentLock = lockVal;
                    this.wasHeldByMe = true;
                    await this.lockRef.onDisconnect().remove();
                    this.startHeartbeat();
                    this.emitStateChange();
                    console.log('[GlobalLock] 强制接管成功:', lockVal);
                    return { ok: true, lock: lockVal };
                }
                return { ok: false, reason: 'aborted' };
            } catch (err) {
                console.error('[GlobalLock] 强制接管失败:', err);
                showToast('强制接管失败: ' + err.message, 'error');
                return { ok: false, reason: 'error', error: err };
            }
        }

        async releaseLock(options = {}) {
            if (!this.lockRef) return { ok: true };

            if (!this.isHeldByMe()) {
                this.stopHeartbeat();
                this.wasHeldByMe = false;
                this.emitStateChange();
                return { ok: true };
            }

            this.isReleasingIntentional = true;

            try {
                // 解锁前先确保未完成的本地修改已经同步到云端
                if (typeof options.beforeRelease === 'function') {
                    await options.beforeRelease();
                }

                await this.lockRef.onDisconnect().cancel();

                await this.lockRef.transaction((current) => {
                    if (current && current.sessionId === this.sessionId) {
                        return null; // 仅删除属于自己的锁
                    }
                    return; // 若已被他人接管，不误删
                });

                this.stopHeartbeat();
                this.wasHeldByMe = false;
                if (this.currentLock && this.currentLock.sessionId === this.sessionId) {
                    this.currentLock = null;
                }
                this.emitStateChange();
                return { ok: true };
            } catch (err) {
                console.error('[GlobalLock] 释放锁失败:', err);
                showToast('释放编辑锁失败: ' + err.message, 'error');
                return { ok: false, error: err };
            } finally {
                this.isReleasingIntentional = false;
            }
        }

        startHeartbeat() {
            this.stopHeartbeat();
            this.heartbeatTimer = setInterval(async () => {
                if (!this.isHeldByMe() || !this.lockRef) {
                    this.stopHeartbeat();
                    return;
                }
                const now = Date.now();
                try {
                    await this.lockRef.transaction((current) => {
                        if (current && current.sessionId === this.sessionId) {
                            return {
                                ...current,
                                lastHeartbeat: now,
                                expiresAt: now + LEASE_TTL_MS
                            };
                        }
                        return;
                    });
                } catch (err) {
                    console.warn('[GlobalLock] 心跳续期失败:', err);
                }
            }, HEARTBEAT_INTERVAL_MS);
        }

        stopHeartbeat() {
            if (this.heartbeatTimer) {
                clearInterval(this.heartbeatTimer);
                this.heartbeatTimer = null;
            }
        }

        emitStateChange() {
            const info = this.getLockInfo();
            window.dispatchEvent(new CustomEvent('globalLockChanged', { detail: info }));
        }
    }

    const manager = new GlobalLockManager();
    window.gGlobalLock = manager;
    window.showSentryToast = showToast;
})();
