/**
 * Web Worker for background data synchronization between Local-First IndexedDB and Server (Firebase).
 * Supports Real-time WebSocket Listening (`on('value')`) for multi-device instant sync.
 */

// Import Firebase JS SDK in Worker context
try {
    importScripts("https://www.gstatic.com/firebasejs/8.10.1/firebase-app.js");
    importScripts("https://www.gstatic.com/firebasejs/8.10.1/firebase-database.js");
} catch (err) {
    console.error("Worker failed to import Firebase scripts:", err);
}

let firebaseApp = null;
let database = null;
let isSyncing = false;
let isListening = false;
let nextSyncPackage = null;
let hasWriteLock = false;
let activeSessionId = null;
let activeFencingToken = 0;

// Handle messages from main thread
self.onmessage = async function(e) {
    const msg = e.data;
    if (!msg || !msg.type) return;

    switch (msg.type) {
        case 'INIT_CONFIG':
            initFirebase(msg.config);
            break;

        case 'SET_LOCK_STATE':
            hasWriteLock = Boolean(msg.hasWriteLock);
            activeSessionId = msg.sessionId || null;
            activeFencingToken = typeof msg.fencingToken === 'number' ? msg.fencingToken : 0;
            if (!hasWriteLock) {
                // 失去编辑锁时立即丢弃排队中的待写数据包，防止脑裂覆盖
                nextSyncPackage = null;
            }
            break;

        case 'FETCH_REMOTE':
            await fetchRemoteData();
            break;

        case 'SYNC_PENDING':
            await handleSyncPending(msg.data);
            break;

        default:
            console.warn("Unknown message type in Worker:", msg.type);
    }
};

function initFirebase(config) {
    if (!firebase.apps.length) {
        firebaseApp = firebase.initializeApp(config);
    } else {
        firebaseApp = firebase.app();
    }
    database = firebase.database();
    postStatus('READY', 'Firebase initialized in worker');

    // 开启长连接 WebSocket 实时订阅，秒级感知其他端（如节点A）的修改
    startRealtimeListener();
}

function startRealtimeListener() {
    if (!database || isListening) return;
    isListening = true;

    database.ref('Portal').on('value', (snapshot) => {
        const jsonPortal = snapshot.val();
        if (jsonPortal) {
            self.postMessage({
                type: 'REMOTE_DATA',
                data: jsonPortal,
                timestamp: Date.now()
            });
            if (!isSyncing) {
                postStatus('SYNCED', '已通过 WebSocket 收到远端实时数据更新');
            }
        }
    }, (err) => {
        console.error("Worker 实时订阅异常:", err);
        postStatus('ERROR', '实时订阅失败: ' + err.message);
    });
}

async function fetchRemoteData() {
    if (!database) {
        postStatus('ERROR', 'Firebase not initialized in worker');
        return;
    }

    postStatus('SYNCING', 'Fetching remote data from server...');

    try {
        const snapshot = await database.ref('Portal').once('value');
        const jsonPortal = snapshot.val();

        if (jsonPortal) {
            self.postMessage({
                type: 'REMOTE_DATA',
                data: jsonPortal,
                timestamp: Date.now()
            });
            postStatus('SYNCED', 'Remote data fetched successfully');
        } else {
            postStatus('SYNCED', 'No remote data found');
        }
    } catch (err) {
        console.error("Worker error fetching remote data:", err);
        postStatus('ERROR', 'Failed to fetch remote data: ' + err.message);
    }
}

async function handleSyncPending(dataPackage) {
    if (!hasWriteLock) {
        self.postMessage({
            type: 'SYNC_ABORTED',
            syncId: dataPackage ? dataPackage.syncId : 0,
            reason: 'NO_WRITE_LOCK'
        });
        return;
    }
    if (isSyncing) {
        // 当已有同步正在进行时，排队缓存最新的数据包，严禁直接丢弃！
        nextSyncPackage = dataPackage;
        return;
    }
    await executeSync(dataPackage);
}

async function executeSync(dataPackage) {
    if (!database) {
        postStatus('ERROR', 'Firebase not initialized in worker');
        self.postMessage({
            type: 'SYNC_ABORTED',
            syncId: dataPackage ? dataPackage.syncId : 0,
            reason: 'NO_DB'
        });
        return;
    }

    if (!hasWriteLock || !activeSessionId || (dataPackage.fencingToken && dataPackage.fencingToken !== activeFencingToken)) {
        self.postMessage({
            type: 'SYNC_ABORTED',
            syncId: dataPackage ? dataPackage.syncId : 0,
            reason: 'LOCK_STALE'
        });
        return;
    }

    isSyncing = true;
    postStatus('SYNCING', 'Syncing local changes to server...');

    try {
        // 写入前向远端二次确认全局锁归属，防止网络延迟导致的过期写包覆盖新持有者
        const lockSnap = await database.ref('PortalLock/sessionId').once('value');
        const remoteHolderSession = lockSnap.val();
        if (remoteHolderSession !== activeSessionId) {
            isSyncing = false;
            hasWriteLock = false;
            nextSyncPackage = null;
            postStatus('SYNCED', '未持有全局编辑锁，已中止写入');
            self.postMessage({
                type: 'SYNC_ABORTED',
                syncId: dataPackage.syncId,
                reason: 'LOCK_MISMATCH'
            });
            return;
        }

        const { jsonFolders, jsonMustHave, Bookmarks, appShutterTabs, kanbanTasks, flags, syncId } = dataPackage;

        const promises = [];

        // Save only modified paths or full Portal
        if (!flags || flags.flagBookmarksChanged || flags.forceAll) {
            if (Bookmarks !== undefined) {
                promises.push(database.ref('Portal/Bookmarks').set(Bookmarks));
            }
        }
        if (!flags || flags.flagDailyToolChanged || flags.forceAll) {
            if (jsonMustHave !== undefined) {
                promises.push(database.ref('Portal/jsonMustHave').set(jsonMustHave));
            }
            if (appShutterTabs !== undefined) {
                promises.push(database.ref('Portal/appShutterTabs').set(appShutterTabs));
            }
            if (kanbanTasks !== undefined) {
                promises.push(database.ref('Portal/kanbanTasks').set(kanbanTasks));
            }
        }
        if (!flags || flags.flagFolderChanged || flags.forceAll) {
            if (jsonFolders !== undefined) {
                promises.push(database.ref('Portal/jsonFolders').set(jsonFolders));
            }
        }

        if (promises.length > 0) {
            await Promise.all(promises);
        }

        isSyncing = false;
        postStatus('SYNCED', 'All changes synced to server');
        self.postMessage({
            type: 'SYNC_COMPLETE',
            syncId: syncId,
            timestamp: Date.now()
        });

        // 检查是否有排队的后续数据包，如有且仍持锁则立即自动执行无缝同步
        if (nextSyncPackage && hasWriteLock) {
            const nextData = nextSyncPackage;
            nextSyncPackage = null;
            await executeSync(nextData);
        } else {
            nextSyncPackage = null;
        }

    } catch (err) {
        isSyncing = false;
        console.error("Worker sync failed:", err);
        postStatus('ERROR', 'Server sync failed: ' + err.message);
        self.postMessage({
            type: 'SYNC_ABORTED',
            syncId: dataPackage ? dataPackage.syncId : 0,
            reason: 'ERROR'
        });

        // 出错后若有后续数据包且仍持锁，继续尝试执行
        if (nextSyncPackage && hasWriteLock) {
            const nextData = nextSyncPackage;
            nextSyncPackage = null;
            await executeSync(nextData);
        } else {
            nextSyncPackage = null;
        }
    }
}

function postStatus(status, message = '') {
    self.postMessage({
        type: 'SYNC_STATUS',
        status: status, // 'READY' | 'SYNCING' | 'SYNCED' | 'ERROR' | 'OFFLINE'
        message: message,
        timestamp: Date.now()
    });
}

