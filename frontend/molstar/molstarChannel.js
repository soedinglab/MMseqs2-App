const CHANNEL_NAME = 'foldseek-molstar';
const PING_TIMEOUT_MS = 300;
const RECEIVED_TIMEOUT_MS = 1000;
const READY_TIMEOUT_MS = 20000;
const ACK_TIMEOUT_MS = 30000;

let channel = null;
let tabWindow = null;
let molstarOpen = false;
let reqCounter = 0;

const stateListeners = new Set();
const readyWaiters = new Set();
const pendingRequests = new Map();

function nextReqId() {
    reqCounter += 1;
    return `${Date.now()}-${reqCounter}`;
}

function setMolstarOpen(next) {
    if (molstarOpen === Boolean(next)) return;
    molstarOpen = Boolean(next);
    for (const listener of stateListeners) listener(molstarOpen);
}

function handleMessage({ data: msg }) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready' || msg.type === 'pong') {
        setMolstarOpen(true);
        for (const resolve of readyWaiters) resolve();
        readyWaiters.clear();
    } else if (msg.type === 'closing') {
        tabWindow = null;
        setMolstarOpen(false);
    } else if (msg.type === 'received') {
        setMolstarOpen(true);
        pendingRequests.get(msg.reqId)?.onReceived();
    } else if (msg.type === 'ack') {
        setMolstarOpen(true);
        pendingRequests.get(msg.reqId)?.onAck(msg);
    }
}

function ensureChannel() {
    if (channel || typeof BroadcastChannel === 'undefined') return channel;
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = handleMessage;
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') probeTab();
    });
    probeTab();
    return channel;
}

function waitForAlive(timeoutMs, pollIntervalMs = 0) {
    if (molstarOpen && pollIntervalMs > 0) return Promise.resolve(true);
    return new Promise((resolve) => {
        const finish = (alive) => {
            readyWaiters.delete(onAlive);
            clearTimeout(timer);
            if (poll) clearInterval(poll);
            resolve(alive);
        };
        const onAlive = () => finish(true);
        readyWaiters.add(onAlive);
        const timer = setTimeout(() => finish(false), timeoutMs);
        const poll = pollIntervalMs > 0
            ? setInterval(() => {
                if (tabWindow?.closed) { tabWindow = null; finish(false); return; }
                channel.postMessage({ type: 'ping', reqId: nextReqId() });
            }, pollIntervalMs)
            : null;
        channel.postMessage({ type: 'ping', reqId: nextReqId() });
    });
}

async function probeTab() {
    if (!ensureChannel()) return false;
    const alive = await waitForAlive(PING_TIMEOUT_MS);
    setMolstarOpen(alive);
    return alive;
}

function sendEntries(entries) {
    const reqId = nextReqId();
    return new Promise((resolve) => {
        const finish = (result) => {
            clearTimeout(receivedTimer);
            clearTimeout(ackTimer);
            pendingRequests.delete(reqId);
            resolve(result);
        };
        const receivedTimer = setTimeout(() => finish({ ok: false, reason: 'no-response' }), RECEIVED_TIMEOUT_MS);
        const ackTimer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), ACK_TIMEOUT_MS);

        pendingRequests.set(reqId, {
            onReceived: () => clearTimeout(receivedTimer),
            onAck: (msg) => finish({ ok: true, added: msg.added || 0, skipped: msg.skipped || 0 }),
        });
        channel.postMessage({ type: 'add-structures', reqId, entries });
    });
}

function openTab({ dark = false, appName = '' } = {}) {
    const url = new URL('molstar.html', `${window.location.origin}/`);
    if (dark) url.searchParams.set('theme', 'dark');
    if (appName) url.searchParams.set('app', appName);
    tabWindow = window.open(url.href, CHANNEL_NAME);
    return Boolean(tabWindow);
}

export function subscribeMolstarTab(listener) {
    ensureChannel();
    stateListeners.add(listener);
    listener(molstarOpen);
    return () => stateListeners.delete(listener);
}

/**
 * Open the standalone Mol* tab synchronously if none is open (popup-blocker safe),
 * then stream exported structures into it over BroadcastChannel.
 */
export async function openOrSendToMolstar(buildEntries, options = {}) {
    if (!ensureChannel()) return { ok: false, reason: 'unsupported', openedNewTab: false };
    if (tabWindow?.closed) tabWindow = null;

    let openedNewTab = !molstarOpen;
    if (openedNewTab && !openTab(options)) {
        return { ok: false, reason: 'popup-blocked', openedNewTab: false };
    }

    const entries = await buildEntries();
    if (!entries?.length) return { ok: false, reason: 'empty', openedNewTab };

    if (openedNewTab && !(await waitForAlive(READY_TIMEOUT_MS, 250))) {
        return { ok: false, reason: 'init-timeout', openedNewTab };
    }

    let result = await sendEntries(entries);
    if (!result.ok && result.reason === 'no-response' && !openedNewTab) {
        setMolstarOpen(false);
        if (!openTab(options)) return { ok: false, reason: 'popup-blocked', openedNewTab: false };
        openedNewTab = true;
        if (!(await waitForAlive(READY_TIMEOUT_MS, 250))) {
            return { ok: false, reason: 'init-timeout', openedNewTab };
        }
        result = await sendEntries(entries);
    }
    return { ...result, openedNewTab };
}
