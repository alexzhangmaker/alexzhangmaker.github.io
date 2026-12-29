// Sentry · 应用导航桌面 数据服务与多端同步中心 (本地优先架构 Local-First)
let gDialyTools = [];
let gAppShutterTabs = [
    { id: 'workbench', name: '⚡ 智能工作台', isFixed: true },
    { id: 'default', name: '常用应用', isFixed: true }
];
let currentActiveAppTabId = 'workbench';
try {
    const savedTab = localStorage.getItem('currentActiveAppTabId');
    if (savedTab) currentActiveAppTabId = savedTab;
} catch (e) {}

let currentSyncId = 0;
let flagDailyToolChanged = false;

// 本地待同步修改的精准脏追踪字典（解决多端并发冲突与误恢复的关键）
const pendingToolEdits = new Map();     // toolId -> toolObject (本地明确新增或编辑的卡片)
const pendingToolDeletions = new Set(); // toolId (本地明确删除的卡片 ID)
const pendingTabEdits = new Map();      // tabId -> tabObject (本地新增或修改的 Tab)
const pendingTabDeletions = new Set();  // tabId (本地明确删除的 Tab ID)

let gKanbanTasks = [
    { id: 'task-1', title: '部署到服务器', status: 'todo', memo: '', createdAt: Date.now() - 3600000 },
    { id: 'task-2', title: '编写使用文档', status: 'in_progress', memo: '19:03:27', createdAt: Date.now() - 7200000 },
    { id: 'task-3', title: '准备katrain', status: 'in_progress', memo: '', createdAt: Date.now() - 5400000 },
    { id: 'task-4', title: '完成每日看板开发', status: 'completed', memo: '', createdAt: Date.now() - 10800000 }
];

window.gKanbanTasks = gKanbanTasks;

// Firebase配置
const firebaseConfig = {
    apiKey: "AIzaSyA6MZ_p5lVuy8TMAqiuV6IRx9fggV44lQs",
    authDomain: "outpost-8d74e.firebaseapp.com",
    databaseURL: "https://outpost-8d74e.asia-southeast1.firebasedatabase.app/",
    projectId: "outpost-8d74e",
    storageBucket: "outpost-8d74e.firebasestorage.app",
    messagingSenderId: "724993324937",
    appId: "1:724993324937:web:ce6c7e6b06489331c79358",
    measurementId: "G-QPHWRTH6BH"
};

const color2Save = "#4f46e5";
const colorSaved = "#4b5563";

// 初始化Firebase（主线程备用）
if (typeof firebase !== 'undefined' && firebase.apps && !firebase.apps.length) {
    firebase.initializeApp(firebaseConfig);
}
const database = typeof firebase !== 'undefined' && firebase.database ? firebase.database() : null;

// Background Web Worker 实例（仅用于只读态实时订阅，写入统一走主线程同连接原子更新）
let syncWorker = null;
let isCloudWriteInFlight = false;
let hasQueuedCloudWrite = false;
let activeCloudWritePromise = null;
let lastCloudWriteError = null;

/**
 * 检查当前客户端是否持有全局编辑锁
 */
function canWriteData() {
    if (window.gGlobalLock && typeof window.gGlobalLock.canEdit === 'function') {
        return window.gGlobalLock.canEdit();
    }
    return false;
}

/**
 * 写操作统一守卫：未持有全局锁时阻止修改并提示用户
 */
function assertWriteLock() {
    if (canWriteData()) return true;
    const msg = '当前为只读模式，请先点击顶部锁图标获取全局编辑锁';
    if (typeof window.showSentryToast === 'function') {
        window.showSentryToast(msg, 'warning');
    } else {
        alert(msg);
    }
    return false;
}

function syncLockStateToWorker() {
    if (!syncWorker || !window.gGlobalLock) return;
    const info = window.gGlobalLock.getLockInfo();
    syncWorker.postMessage({
        type: 'SET_LOCK_STATE',
        hasWriteLock: info.canEdit,
        sessionId: info.mySessionId,
        fencingToken: info.fencingToken
    });
}

/**
 * 在主线程同一 Firebase 连接上执行单次原子更新（彻底消除多路径 .set 撕裂与双连接竞态）
 */
async function flushCloudWriteQueue() {
    if (activeCloudWritePromise) {
        hasQueuedCloudWrite = true;
        return activeCloudWritePromise;
    }

    activeCloudWritePromise = (async () => {
        lastCloudWriteError = null;
        do {
            hasQueuedCloudWrite = false;

            if (!canWriteData() || !database) {
                console.warn('[DataAPI] 未持有全局编辑锁或数据库未就绪，停止云端写入');
                break;
            }

            const lockInfo = window.gGlobalLock.getLockInfo();
            const mySessionId = lockInfo.mySessionId;
            const myFencingToken = lockInfo.fencingToken;

            const payload = {
                jsonMustHave: gDialyTools,
                appShutterTabs: gAppShutterTabs,
                kanbanTasks: gKanbanTasks,
                _meta: {
                    updatedAt: Date.now(),
                    updatedBy: lockInfo.myDeviceName || 'Unknown',
                    sessionId: mySessionId,
                    fencingToken: myFencingToken
                }
            };

            isCloudWriteInFlight = true;
            updateSaveIconStatus('SYNCING');

            try {
                // 写入前在主线程同一连接上确认锁仍归本机所有
                const lockSnap = await database.ref('PortalLock/sessionId').once('value');
                if (lockSnap.val() !== mySessionId) {
                    throw new Error('全局编辑锁已失效或被其他设备接管，已中止写入');
                }

                // 单次原子多路径 update，保证 jsonMustHave / appShutterTabs / kanbanTasks 一起生效
                await database.ref('Portal').update(payload);

                // 同步成功后更新本地 IndexedDB 缓存
                if (window.dbStorage) {
                    try {
                        await window.dbStorage.saveLocalAppState({
                            jsonMustHave: gDialyTools,
                            appShutterTabs: gAppShutterTabs,
                            kanbanTasks: gKanbanTasks
                        });
                    } catch (e) {
                        console.error("IndexedDB 保存失败:", e);
                    }
                }

                // 仅当没有新的排队写入时才清除脏标记
                if (!hasQueuedCloudWrite) {
                    flagDailyToolChanged = false;
                    pendingToolEdits.clear();
                    pendingToolDeletions.clear();
                    pendingTabEdits.clear();
                    pendingTabDeletions.clear();
                    updateSaveIconStatus('SYNCED');
                }
                console.log('[DataAPI] 云端原子同步成功, fencingToken =', myFencingToken);
            } catch (err) {
                lastCloudWriteError = err;
                console.error('[DataAPI] 云端原子同步失败:', err);
                updateSaveIconStatus('ERROR');
                throw err;
            } finally {
                isCloudWriteInFlight = false;
            }
        } while (hasQueuedCloudWrite && canWriteData());
    })();

    try {
        await activeCloudWritePromise;
    } finally {
        activeCloudWritePromise = null;
    }
}

/**
 * 释放锁前确保所有本地修改已真实写入 Firebase 并收到服务端 ACK
 * 若写入失败则抛出异常，阻止释放锁，避免修改丢失
 */
async function flushPendingSyncBeforeUnlock() {
    if (!canWriteData()) return;

    // 如果有正在进行的写入，或仍有未落库的脏修改，必须等待最终一次原子同步完成
    if (activeCloudWritePromise) {
        await activeCloudWritePromise;
    }

    const hasDirty = flagDailyToolChanged ||
                     pendingToolEdits.size > 0 ||
                     pendingToolDeletions.size > 0 ||
                     pendingTabEdits.size > 0 ||
                     pendingTabDeletions.size > 0 ||
                     lastCloudWriteError !== null;

    if (hasDirty) {
        await flushCloudWriteQueue();
    }
}

/**
 * 获取锁成功后立即从 Firebase REST 端点拉取最新权威快照（绕过 SDK 本地旧缓存），
 * 确保本次编辑一定基于云端最新版本开始。
 */
async function asyncRefreshRemoteAfterLock() {
    let jsonPortal = null;
    try {
        const restUrl = `${firebaseConfig.databaseURL.replace(/\/$/, '')}/Portal.json?t=${Date.now()}`;
        const resp = await fetch(restUrl, { cache: 'no-store' });
        if (resp.ok) {
            jsonPortal = await resp.json();
        }
    } catch (e) {
        console.warn('[DataAPI] REST 拉取最新快照失败，降级使用 SDK once:', e);
    }

    if (!jsonPortal && database) {
        try {
            const snapshot = await database.ref('Portal').once('value');
            jsonPortal = snapshot.val();
        } catch (err) {
            console.error("获取锁后刷新远端数据失败:", err);
        }
    }

    if (jsonPortal) {
        gDialyTools = sanitizeArray(jsonPortal.jsonMustHave);
        gAppShutterTabs = sanitizeArray(jsonPortal.appShutterTabs);
        ensureDefaultAppShutterTabs();
        if (jsonPortal.kanbanTasks) {
            gKanbanTasks = sanitizeArray(jsonPortal.kanbanTasks);
            window.gKanbanTasks = gKanbanTasks;
        }
        flagDailyToolChanged = false;
        pendingToolEdits.clear();
        pendingToolDeletions.clear();
        pendingTabEdits.clear();
        pendingTabDeletions.clear();

        if (window.dbStorage) {
            await window.dbStorage.saveLocalAppState({
                jsonMustHave: gDialyTools,
                appShutterTabs: gAppShutterTabs,
                kanbanTasks: gKanbanTasks
            });
        }
        updateSaveIconStatus('SYNCED');
        window.dispatchEvent(new CustomEvent('appDataUpdated'));
        console.log('[DataAPI] 获取锁后已刷新最新云端权威快照');
    }
}

window.canWriteData = canWriteData;
window.assertWriteLock = assertWriteLock;
window.flushPendingSyncBeforeUnlock = flushPendingSyncBeforeUnlock;
window.asyncRefreshRemoteAfterLock = asyncRefreshRemoteAfterLock;

// 监听全局锁状态变化并同步给 Worker
window.addEventListener('globalLockChanged', () => {
    syncLockStateToWorker();
});

// 失去全局锁时清空未提交脏标记并拉取远端权威数据，彻底杜绝覆盖
window.addEventListener('globalLockLost', () => {
    hasQueuedCloudWrite = false;
    flagDailyToolChanged = false;
    pendingToolEdits.clear();
    pendingToolDeletions.clear();
    pendingTabEdits.clear();
    pendingTabDeletions.clear();
    syncLockStateToWorker();
    if (syncWorker) {
        syncWorker.postMessage({ type: 'FETCH_REMOTE' });
    }
});

function initSyncWorker() {
    if (syncWorker || typeof Worker === 'undefined') return;

    try {
        syncWorker = new Worker('./js/syncWorker.js?v=20261229-1');

        // 发送 Firebase 配置给 Worker
        syncWorker.postMessage({
            type: 'INIT_CONFIG',
            config: firebaseConfig
        });

        // 同步当前锁状态给 Worker
        syncLockStateToWorker();

        // 监听 Worker 的实时数据推送（仅在只读模式下生效）
        syncWorker.onmessage = async (e) => {
            const msg = e.data;
            if (!msg || !msg.type) return;

            if (msg.type === 'REMOTE_DATA') {
                await handleRemoteDataUpdate(msg.data);
            }
        };

        // 网络恢复在线时：仅在只读模式下拉取远端最新数据，绝不反向覆盖云端
        window.addEventListener('online', () => {
            if (!canWriteData() && syncWorker) {
                console.log("网络恢复在线，拉取远端最新数据...");
                syncWorker.postMessage({ type: 'FETCH_REMOTE' });
            }
        });

    } catch (err) {
        console.warn("无法启动 Web Worker:", err);
    }
}

function updateSaveIconStatus(status) {
    const svgElement = document.querySelector('#idBTNSaveChange');
    if (!svgElement) return;

    const path = svgElement.querySelector('path') || svgElement;
    if (status === 'SYNCED') {
        path.setAttribute('fill', colorSaved);
        svgElement.setAttribute('title', '数据已同步到本地与云端');
    } else if (status === 'SYNCING') {
        path.setAttribute('fill', color2Save);
        svgElement.setAttribute('title', '正在同步到云端...');
    } else if (status === 'ERROR') {
        path.setAttribute('fill', '#EF4444');
        svgElement.setAttribute('title', '云端同步失败，请点击保存重试');
    }
}

/**
 * 本地数据持久化并执行主线程原子云端同步
 */
async function persistLocalAndSync(flags = {}) {
    if (!canWriteData()) {
        console.warn('[DataAPI] 未持有全局编辑锁，已拦截本次同步写入');
        return false;
    }

    currentSyncId++;

    // 1. 立即持久化到本地 IndexedDB
    if (window.dbStorage) {
        try {
            await window.dbStorage.saveLocalAppState({
                jsonMustHave: gDialyTools,
                appShutterTabs: gAppShutterTabs,
                kanbanTasks: gKanbanTasks
            });
        } catch (e) {
            console.error("IndexedDB 保存失败:", e);
        }
    }

    // 2. 通过主线程同一 Firebase 连接原子写入云端
    try {
        await flushCloudWriteQueue();
        return true;
    } catch (err) {
        if (typeof window.showSentryToast === 'function') {
            window.showSentryToast('云端同步失败: ' + err.message, 'error');
        }
        return false;
    }
}

function ensureDefaultAppShutterTabs() {
    if (!gAppShutterTabs || !Array.isArray(gAppShutterTabs) || gAppShutterTabs.length === 0) {
        gAppShutterTabs = [
            { id: 'workbench', name: '⚡ 智能工作台', isFixed: true },
            { id: 'default', name: '常用应用', isFixed: true }
        ];
        return;
    }
    // 确保 'workbench' 标签存在并置于最前
    if (!gAppShutterTabs.some(t => t.id === 'workbench')) {
        gAppShutterTabs.unshift({ id: 'workbench', name: '⚡ 智能工作台', isFixed: true });
    } else {
        const wbTab = gAppShutterTabs.find(t => t.id === 'workbench');
        if (wbTab) {
            wbTab.name = '⚡ 智能工作台';
            wbTab.isFixed = true;
        }
    }
    // 确保 'default' 标签存在
    if (!gAppShutterTabs.some(t => t.id === 'default')) {
        gAppShutterTabs.push({ id: 'default', name: '常用应用', isFixed: true });
    } else {
        const defTab = gAppShutterTabs.find(t => t.id === 'default');
        if (defTab) {
            defTab.name = '常用应用';
            defTab.isFixed = true;
        }
    }
}

function sanitizeArray(val) {
    if (!val) return [];
    if (Array.isArray(val)) return val;
    if (typeof val === 'object') return Object.values(val);
    return [];
}

/**
 * 处理从 Firebase 实时推送回来的云端数据快照 (WebSocket on('value'))
 * 关键规则（单写多读全局锁模型）：
 * 1. 当本机持有全局编辑锁时，本机是唯一权威写入者，直接忽略所有远端回声快照，
 *    彻底杜绝写入过程中或网络延迟回声覆盖本地正在编辑的数据（包括看板与 Tab 顺序）！
 * 2. 当本机处于只读模式时，云端即权威真理，直接应用云端全量数据，绝不回写云端！
 */
async function handleRemoteDataUpdate(jsonPortal) {
    if (!jsonPortal) return;

    // 持锁编辑期间：忽略远端推送回声，防止覆盖本地修改
    if (canWriteData()) {
        return;
    }

    gDialyTools = sanitizeArray(jsonPortal.jsonMustHave);
    gAppShutterTabs = sanitizeArray(jsonPortal.appShutterTabs);
    ensureDefaultAppShutterTabs();

    if (jsonPortal.kanbanTasks) {
        gKanbanTasks = sanitizeArray(jsonPortal.kanbanTasks);
        window.gKanbanTasks = gKanbanTasks;
    }

    // 仅在本地持久化以备离线秒开，绝不回写云端
    if (window.dbStorage) {
        await window.dbStorage.saveLocalAppState({
            jsonMustHave: gDialyTools,
            appShutterTabs: gAppShutterTabs,
            kanbanTasks: gKanbanTasks
        });
    }

    updateSaveIconStatus('SYNCED');
    window.dispatchEvent(new CustomEvent('appDataUpdated'));
}

/**
 * 应用快门 Tab 管理方法
 */
function plusAppShutterTab(tabName) {
    if (!assertWriteLock()) return null;
    if (!tabName || !tabName.trim()) return null;
    const name = tabName.trim();
    const exists = gAppShutterTabs.some(t => t.name === name);
    if (exists) {
        alert('Tab 分类名称已存在');
        return null;
    }
    const newTab = {
        id: crypto.randomUUID(),
        name: name,
        createdAt: Date.now(),
        updatedAt: Date.now()
    };
    pendingTabDeletions.delete(newTab.id);
    pendingTabEdits.set(newTab.id, newTab);

    gAppShutterTabs.push(newTab);
    currentActiveAppTabId = newTab.id;
    try {
        localStorage.setItem('currentActiveAppTabId', newTab.id);
    } catch (e) {}

    flagDailyToolChanged = true;
    persistLocalAndSync();
    return newTab;
}

function removeAppShutterTab(tabId) {
    if (!assertWriteLock()) return false;
    const tabObj = gAppShutterTabs.find(t => t.id === tabId);
    if (tabId === 'default' || tabId === 'workbench' || tabId === 'kanban' || (tabObj && tabObj.isFixed)) {
        alert('系统默认 Tab 无法删除');
        return false;
    }
    const index = gAppShutterTabs.findIndex(t => t.id === tabId);
    if (index !== -1) {
        pendingTabEdits.delete(tabId);
        pendingTabDeletions.add(tabId);

        gAppShutterTabs.splice(index, 1);
        if (gDialyTools) {
            gDialyTools.forEach(tool => {
                if (tool.tabId === tabId) {
                    tool.tabId = 'default';
                    tool.updatedAt = Date.now();
                    pendingToolEdits.set(tool.id, tool);
                }
            });
        }
        currentActiveAppTabId = 'workbench';
        try {
            localStorage.setItem('currentActiveAppTabId', 'workbench');
        } catch (e) {}

        flagDailyToolChanged = true;
        persistLocalAndSync();
        return true;
    }
    return false;
}

function reorderAppShutterTabs(newTabsArray) {
    if (!assertWriteLock()) return;
    if (!newTabsArray || !Array.isArray(newTabsArray)) return;
    gAppShutterTabs = newTabsArray;
    gAppShutterTabs.forEach(t => {
        t.updatedAt = Date.now();
        pendingTabEdits.set(t.id, t);
    });
    flagDailyToolChanged = true;
    persistLocalAndSync();
}

/**
 * 看板任务管理方法
 */
function addKanbanTask(title, status = 'todo') {
    if (!assertWriteLock()) return null;
    if (!title || !title.trim()) return null;
    const task = {
        id: 'task-' + crypto.randomUUID(),
        title: title.trim(),
        status: status,
        memo: '',
        createdAt: Date.now(),
        updatedAt: Date.now()
    };
    gKanbanTasks.push(task);
    flagDailyToolChanged = true;
    persistLocalAndSync();
    return task;
}

function deleteKanbanTask(taskId) {
    if (!assertWriteLock()) return false;
    const index = gKanbanTasks.findIndex(t => t.id === taskId);
    if (index !== -1) {
        gKanbanTasks.splice(index, 1);
        flagDailyToolChanged = true;
        persistLocalAndSync();
        return true;
    }
    return false;
}

function updateKanbanTaskStatus(taskId, newStatus) {
    if (!assertWriteLock()) return false;
    const task = gKanbanTasks.find(t => t.id === taskId);
    if (task) {
        task.status = newStatus;
        task.updatedAt = Date.now();
        flagDailyToolChanged = true;
        persistLocalAndSync();
        return true;
    }
    return false;
}

function updateKanbanTaskMemo(taskId, memoText) {
    if (!assertWriteLock()) return false;
    const task = gKanbanTasks.find(t => t.id === taskId);
    if (task) {
        task.memo = memoText;
        task.updatedAt = Date.now();
        flagDailyToolChanged = true;
        persistLocalAndSync();
        return true;
    }
    return false;
}

/**
 * 本地优先的加载数据入口
 */
async function asyncLoadAppData() {
    // 0. 初始化全局分布式编辑锁（默认只读模式）
    if (window.gGlobalLock && database) {
        window.gGlobalLock.init(database);
    }

    // 1. 初始化 Worker
    initSyncWorker();

    // 2. 优先从 IndexedDB 读取本地数据以秒开页面
    let localData = null;
    try {
        if (window.dbStorage) {
            localData = await window.dbStorage.getLocalAppState();
        }
    } catch (e) {
        console.warn("读取本地 IndexedDB 失败，降级拉取远端:", e);
    }

    if (localData) {
        console.log("🚀 [Local-First] 从本地 IndexedDB 成功加载缓存:", localData);
        gDialyTools = localData.jsonMustHave || [];
        gAppShutterTabs = localData.appShutterTabs || [];
        ensureDefaultAppShutterTabs();
        if (localData.kanbanTasks) {
            gKanbanTasks = localData.kanbanTasks;
        }

        // 初始化加载时，尚未有任何本地待提交变更
        flagDailyToolChanged = false;
        pendingToolEdits.clear();
        pendingToolDeletions.clear();
        pendingTabEdits.clear();
        pendingTabDeletions.clear();
        updateSaveIconStatus('SYNCED');
    }

    // 3. 如果本地完全没有缓存数据，同步从 Firebase 拉取初始数据
    if (!localData && database) {
        console.log("☁️ 首次运行，本地无缓存，从 Firebase 获取初始数据...");
        try {
            const snapshot = await database.ref('Portal').once('value');
            const jsonPortal = snapshot.val();
            if (jsonPortal) {
                gDialyTools = jsonPortal.jsonMustHave || [];
                gAppShutterTabs = jsonPortal.appShutterTabs || [];
                ensureDefaultAppShutterTabs();
                if (jsonPortal.kanbanTasks) {
                    gKanbanTasks = jsonPortal.kanbanTasks;
                }

                if (window.dbStorage) {
                    await window.dbStorage.saveLocalAppState({
                        jsonMustHave: gDialyTools,
                        appShutterTabs: gAppShutterTabs,
                        kanbanTasks: gKanbanTasks
                    });
                }
                updateSaveIconStatus('SYNCED');
            }
        } catch (err) {
            console.error("加载 Firebase 初始数据失败:", err);
        }
    } else {
        // 本地已有缓存，通知 Worker 在后台拉取最新远端数据（并通过 WebSocket 持续监听）
        if (syncWorker) {
            syncWorker.postMessage({ type: 'FETCH_REMOTE' });
        }
    }
}

/**
 * 手动保存并同步数据
 */
async function asyncSaveAppData() {
    if (!assertWriteLock()) return false;
    flagDailyToolChanged = true;
    const ok = await persistLocalAndSync({ forceAll: true });
    if (ok && typeof window.showSentryToast === 'function') {
        window.showSentryToast('数据已成功保存并同步到云端', 'success');
    }
    return ok;
}

function normalizeUrl(url) {
    if (!url) return '';
    let str = url.trim().toLowerCase();
    str = str.replace(/^https?:\/\//, '');
    str = str.replace(/\/+$/, '');
    return str;
}

/**
 * 添加应用到导航桌面
 */
function plusDailyTool(jsonTool) {
    if (!assertWriteLock()) return false;
    const targetUrl = jsonTool.data ? jsonTool.data.url : jsonTool.url;
    const targetNorm = normalizeUrl(targetUrl);

    if (targetNorm && gDialyTools) {
        const isDuplicate = gDialyTools.some(tool => {
            const toolUrl = tool.data ? tool.data.url : tool.url;
            return normalizeUrl(toolUrl) === targetNorm;
        });

        if (isDuplicate) {
            alert("该应用 URL 已经存在，无法重复添加！");
            return false;
        }
    }

    if (!jsonTool.id) jsonTool.id = crypto.randomUUID();
    jsonTool.updatedAt = Date.now();
    if (!jsonTool.data) {
        jsonTool.data = {
            url: jsonTool.url || '',
            memo: jsonTool.memo || ''
        };
    }

    pendingToolDeletions.delete(jsonTool.id);
    pendingToolEdits.set(jsonTool.id, jsonTool);

    gDialyTools.push(jsonTool);
    flagDailyToolChanged = true;
    persistLocalAndSync();
    return true;
}

/**
 * 更新应用信息
 */
function updateDailyTool(toolID, updateFields) {
    if (!assertWriteLock()) return false;
    const tool = gDialyTools.find(t => t.id === toolID);
    if (!tool) return false;

    if (updateFields.title !== undefined) tool.title = updateFields.title;
    if (!tool.data) tool.data = {};
    if (updateFields.url !== undefined) tool.data.url = updateFields.url;
    if (updateFields.memo !== undefined) tool.data.memo = updateFields.memo;
    if (updateFields.tabId !== undefined) tool.tabId = updateFields.tabId;
    tool.updatedAt = Date.now();

    pendingToolDeletions.delete(tool.id);
    pendingToolEdits.set(tool.id, tool);

    flagDailyToolChanged = true;
    persistLocalAndSync();
    return true;
}

/**
 * 从导航桌面移除应用
 */
function removeDailyTool(toolID) {
    if (!assertWriteLock()) return false;
    if (!toolID) return false;

    pendingToolEdits.delete(toolID);
    pendingToolDeletions.add(toolID);

    for (let i = 0; i < gDialyTools.length; i++) {
        if (gDialyTools[i].id == toolID) {
            gDialyTools.splice(i, 1);
            flagDailyToolChanged = true;
            persistLocalAndSync();
            return true;
        }
    }
    return false;
}