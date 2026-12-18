'use strict';

const https = require('https');
const crypto = require('crypto');
const zlib = require('zlib');

const DEFAULT_PAGE_URL =
    'https://wapact.189.cn:9001/JinDouMall/JinDouMall_luckDraw.html';

const PAGE_HOST = 'wapact.189.cn';
const PAGE_PATH = '/JinDouMall/JinDouMall_luckDraw.html';
const UA = process.env.WX_USER_AGENT ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
    'AppleWebKit/537.36 (KHTML, like Gecko) ' +
    'Chrome/132.0.0.0 Safari/537.36';

const TIMEOUT = 20000;

function sha256(value) {
    return crypto
        .createHash('sha256')
        .update(String(value))
        .digest('hex');
}

function log(title, value) {
    console.log(
        '[' + new Date().toISOString() + '] ' +
        title +
        (value === undefined ? '' : '：' + value)
    );
}

function isAllowedUrl(url) {
    return (
        url.protocol === 'https:' &&
        url.hostname === PAGE_HOST &&
        url.port === '9001'
    );
}


function requestText(inputUrl, redirectCount) {
    redirectCount = redirectCount || 0;

    return new Promise((resolve, reject) => {
        if (redirectCount > 5) {
            reject(new Error('重定向次数过多'));
            return;
        }

        let url;

        try {
            url = new URL(inputUrl);
        } catch (e) {
            reject(new Error('URL 格式无效：' + e.message));
            return;
        }

        if (!isAllowedUrl(url)) {
            reject(
                new Error(
                    '拒绝访问非商城官方 HTTPS 地址：' +
                    url.origin
                )
            );
            return;
        }

        const req = https.get(url, {
            headers: {
                'User-Agent': UA,
                'Accept': '*/*',
                'Accept-Encoding': 'identity',
                'Connection': 'close'
            }
        }, res => {
            const status = res.statusCode || 0;

            if (
                status >= 300 &&
                status < 400 &&
                res.headers.location
            ) {
                res.resume();

                const nextUrl = new URL(
                    res.headers.location,
                    url
                ).href;

                requestText(
                    nextUrl,
                    redirectCount + 1
                ).then(resolve, reject);

                return;
            }

            const chunks = [];

            res.on('data', chunk => {
                chunks.push(chunk);
            });

            res.on('end', () => {
                try {
                    const rawBuffer = Buffer.concat(chunks);

                    const contentEncoding = String(
                        res.headers['content-encoding'] || 'identity'
                    ).toLowerCase();

                    let decodedBuffer = rawBuffer;

                    const encodings = contentEncoding
                        .split(',')
                        .map(item => item.trim())
                        .filter(item => item && item !== 'identity')
                        .reverse();

                    for (const encoding of encodings) {
                        if (encoding === 'gzip' || encoding === 'x-gzip') {
                            decodedBuffer = zlib.gunzipSync(decodedBuffer);
                        } else if (encoding === 'deflate') {
                            decodedBuffer = zlib.inflateSync(decodedBuffer);
                        } else if (encoding === 'br') {
                            if (!zlib.brotliDecompressSync) {
                                throw new Error(
                                    '当前 Node.js 不支持 Brotli 解压'
                                );
                            }

                            decodedBuffer = zlib.brotliDecompressSync(
                                decodedBuffer
                            );
                        } else {
                            throw new Error(
                                '不支持的 Content-Encoding：' + encoding
                            );
                        }
                    }

                    resolve({
                        status,
                        headers: res.headers,
                        body: decodedBuffer.toString('utf8'),
                        url: url.href,

                        rawBytes: rawBuffer.length,
                        decodedBytes: decodedBuffer.length,
                        contentEncoding
                    });

                } catch (e) {
                    reject(
                        new Error(
                            'HTTP 响应解压失败：' + e.message
                        )
                    );
                }
            });
        });

        req.setTimeout(TIMEOUT, () => {
            req.destroy(
                new Error('请求超时')
            );
        });

        req.on('error', reject);
    });
}


function parseAttributes(tag) {
    const result = {};

    const body = tag.replace(
        /^<[^\s>]+/,
        ''
    ).replace(/\/?>$/, '');

    const regex =
        /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;

    let match;

    while ((match = regex.exec(body)) !== null) {
        result[match[1].toLowerCase()] =
            match[2] !== undefined
                ? match[2]
                : match[3] !== undefined
                    ? match[3]
                    : match[4];
    }

    return result;
}


function extractChallenge(html) {
    const metas = [];
    const scripts = [];

    let match;

    const metaRegex = /<meta\b[^>]*>/gi;

    while ((match = metaRegex.exec(html)) !== null) {
        metas.push(parseAttributes(match[0]));
    }

    const scriptRegex =
        /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;

    while ((match = scriptRegex.exec(html)) !== null) {
        const attrs = parseAttributes(
            '<script ' + match[1] + '>'
        );

        scripts.push({
            src: attrs.src || '',
            code: match[2] || '',
            index: scripts.length
        });
    }

    const challengeMeta = metas.find(item =>
        item.id &&
        item.content &&
        item.r === 'm'
    );

    if (!challengeMeta) {
        throw new Error(
            '商城 HTML 中没有找到 r=m 的挑战 meta 标签'
        );
    }

    // 商城页面先执行这段 inline bootstrap，再加载 WAF。
    const bootstrapScript = scripts.find(item =>
        !item.src &&
        /\$_ts\s*=\s*window/.test(item.code) &&
        /\$_ts\.nsd\s*=/.test(item.code) &&
        /\$_ts\.cd\s*=/.test(item.code)
    );

    if (!bootstrapScript) {
        throw new Error(
            '商城 HTML 中没有找到设置 $_ts.nsd / $_ts.cd 的初始化脚本'
        );
    }

    const wafScript = scripts.find(item =>
        item.src &&
        /\/uGSqONJqK5dW\/.*\.js(?:[?#]|$)/i.test(item.src)
    );

    if (!wafScript) {
        throw new Error(
            '商城 HTML 中没有找到 WAF 外部脚本地址'
        );
    }

    if (bootstrapScript.index >= wafScript.index) {
        throw new Error(
            '商城初始化脚本顺序异常：bootstrap 不在 WAF 之前'
        );
    }

    // 只执行 WAF 之前的内联初始化脚本；WAF 之后的商城业务脚本全部跳过。
    const preWafScripts = scripts.filter(item =>
        !item.src &&
        item.index < wafScript.index &&
        item.code.trim()
    );

    return {
        content: challengeMeta.content,
        tsID: challengeMeta.id,
        nsd: (bootstrapScript.code.match(/\$_ts\.nsd\s*=\s*([^;]+)/) || [])[1] || '',
        preWafCode: preWafScripts
            .map(item => item.code.trim())
            .join('\n;\n'),
        preWafScripts: preWafScripts.map(item => ({
            index: item.index,
            code: item.code.trim()
        })),
        wafSrc: wafScript.src,
        wafIndex: wafScript.index,
        scriptCount: scripts.length,
        bootstrapIndex: bootstrapScript.index
    };
}

function createCookieDocument(pagePath, pageHost, pageProtocol) {
    const store = new Map();
    const writes = [];
    const reads = [];
    const events = [];
    let currentPhase = 'setup';
    let eventSequence = 0;

    let challengeMetaId = null;
    let challengeMetaContent = '';

    function cookieKey(name, domain, path) {
        return name + '|' + domain + '|' + path;
    }

    function domainMatches(cookieDomain, host) {
        cookieDomain = String(cookieDomain || '')
            .replace(/^\./, '')
            .toLowerCase();

        host = String(host || '').toLowerCase();

        return host === cookieDomain || host.endsWith('.' + cookieDomain);
    }

    function pathMatches(requestPath, cookiePath) {
                if (!cookiePath) cookiePath = '/';
        if (requestPath === cookiePath) return true;
        if (!requestPath.startsWith(cookiePath)) return false;
        if (cookiePath.endsWith('/')) return true;
        return requestPath.charAt(cookiePath.length) === '/';
    }

    function readCookie() {
        const now = Date.now();
        const result = [];

        for (const item of store.values()) {
            if (item.expires && item.expires <= now) continue;
            if (!pathMatches(pagePath, item.path)) continue;

            if (item.hostOnly ?
                pageHost.toLowerCase() !== item.domain :
                !domainMatches(item.domain, pageHost)) {
                continue;
            }

            if (item.secure && pageProtocol !== 'https:') continue;
            result.push(item.name + '=' + item.value);
        }

        // 只记录 Cookie 名称、执行阶段和调用栈，不记录 Cookie 值。
        const names = result.map(item => item.slice(0, item.indexOf('=')));
        const stack = new Error().stack
            .split('\n')
            .slice(2, 7)
            .join('\n');

        if (reads.length < 200) {
            reads.push({
                index: reads.length + 1,
                phase: currentPhase,
                count: result.length,
                names,
                stack
            });
        }

        if (events.length < 500) {
            events.push({
                sequence: ++eventSequence,
                type: 'read',
                phase: currentPhase,
                count: result.length,
                names,
                stack
            });
        }

        return result.join('; ');
    }

    function writeCookie(raw) {
        raw = String(raw);

        const parts = raw.split(';');
        const first = parts.shift().trim();
        const equalIndex = first.indexOf('=');

        if (equalIndex <= 0) return;

        const name = first.slice(0, equalIndex).trim();
        const value = first.slice(equalIndex + 1);

        const lastSlash = pagePath.lastIndexOf('/');
        const defaultPath = lastSlash <= 0 ? '/' : pagePath.slice(0, lastSlash);

        const item = {
            name,
            value,
            path: defaultPath,
            domain: pageHost.toLowerCase(),
            hostOnly: true,
            expires: 0,
            secure: false,
            httpOnlyRequested: false,
            sameSite: '',
            priority: ''
        };

        let maxAge = null;
        const attributes = [];

        for (const part of parts) {
            const index = part.indexOf('=');
            const key = (
                index >= 0 ? part.slice(0, index) : part
            ).trim().toLowerCase();
            const val = index >= 0 ? part.slice(index + 1).trim() : '';

            attributes.push(key);

            if (key === 'path' && val.startsWith('/')) {
                item.path = val;
            } else if (key === 'domain' && val) {
                item.domain = val.toLowerCase().replace(/^\./, '');
                item.hostOnly = false;
            } else if (key === 'expires' && val) {
                const parsed = Date.parse(val);
                if (!Number.isNaN(parsed)) item.expires = parsed;
            } else if (key === 'max-age') {
                const parsed = Number.parseInt(val, 10);
                if (!Number.isNaN(parsed)) maxAge = parsed;
            } else if (key === 'secure') {
                item.secure = true;
            } else if (key === 'httponly') {
                // document.cookie 无权创建 HttpOnly Cookie；仅记录请求了该属性。
                item.httpOnlyRequested = true;
            } else if (key === 'samesite') {
                item.sameSite = val;
            } else if (key === 'priority') {
                item.priority = val;
            }
        }

        if (maxAge !== null) {
            item.expires = Date.now() + maxAge * 1000;
        }

        const key = cookieKey(item.name, item.domain, item.path);
        const deleting =
            (item.expires && item.expires <= Date.now()) ||
            (maxAge !== null && maxAge <= 0);

        let rejected = false;
        let reason = '';

        if (!item.name || /[\x00-\x20\x7f()<>@,;:\\"\/\[\]?={}]/.test(item.name)) {
            rejected = true;
            reason = 'Cookie 名称包含非法字符';
        } else if (
            item.hostOnly ?
                pageHost.toLowerCase() !== item.domain :
                !domainMatches(item.domain, pageHost)
        ) {
            rejected = true;
            reason = 'Domain 不匹配';
        } else if (item.secure && pageProtocol !== 'https:') {
            rejected = true;
            reason = 'Secure Cookie 不允许通过非 HTTPS 页面写入';
        }

        if (!rejected) {
            if (deleting) {
                store.delete(key);
            } else {
                store.set(key, item);
            }
        }

        const writeStack = new Error().stack
            .split('\n')
            .slice(2, 8)
            .join('\n');

        const writeRecord = {
            name,
            valueLength: value.length,
            hash: sha256(value).slice(0, 16),
            path: item.path,
            domain: item.domain,
            hostOnly: item.hostOnly,
            expires: item.expires ? new Date(item.expires).toISOString() : '',
            maxAge,
            secure: item.secure,
            httpOnlyRequested: item.httpOnlyRequested,
            sameSite: item.sameSite,
            priority: item.priority,
            attributes,
            deleting,
            rejected,
            reason,
            phase: currentPhase,
            stack: writeStack
        };

        writes.push(writeRecord);

        if (events.length < 500) {
            events.push({
                sequence: ++eventSequence,
                type: 'write',
                phase: currentPhase,
                name,
                valueLength: value.length,
                hash: writeRecord.hash,
                path: item.path,
                domain: item.domain,
                attributes,
                deleting,
                rejected,
                reason,
                stack: writeStack
            });
        }
    }

    const HTMLCollection = [];
    HTMLCollection.length = 0;

    const div = {
        getElementsByTagName() {
            return HTMLCollection;
        },
        innerHTML: ''
    };

    const metav = {
        get id() { return challengeMetaId; },
        set id(value) { challengeMetaId = value; },
        get content() { return challengeMetaContent; },
        set content(value) { challengeMetaContent = value; },
        r: 'm',
        getAttribute(name) {
            if (name === 'r') return 'm';
            return null;
        },
        parentNode: {
            removeChild() {}
        }
    };

    const document = {
        characterSet: 'UTF-8',
        charset: 'UTF-8',
        createElement(name) {
            if (String(name).toLowerCase() === 'div') return div;
            return {};
        },
        getElementsByTagName(name) {
            if (name === 'script') return {};
            if (name === 'base') return { length: 0 };
            return {};
        },
        documentElement: {
            addEventListener() {}
        },
        addEventListener() {},
        attachEvent() {},
        appendChild() {},
        removeChild() {},
        getElementById(id) {
            if (id === challengeMetaId) return metav;
            if (id === 'root-hammerhead-shadow-ui') return null;
            return {};
        }
    };

    Object.defineProperty(document, 'cookie', {
        configurable: true,
        get: readCookie,
        set: writeCookie
    });

    return {
        document,
        writes,
        reads,
        events,
        readCookie,
        setPhase(phase) {
            currentPhase = String(phase || 'unknown');
        },
        setMeta(id, content) {
            challengeMetaId = id;
            challengeMetaContent = content;
        }
    };
}


function extractGeneratedPCookie(cookieString, writes) {
    const cookiePairs = String(cookieString || '').split(';')
        .map(item => item.trim()).filter(Boolean).map(item => {
            const index = item.indexOf('=');
            return index < 0 ? { name: item, value: '' } :
                { name: item.slice(0, index), value: item.slice(index + 1) };
        });
    const enableCookies = cookiePairs.filter(item => item.name.startsWith('enable_'));
    let pCookie = null;
    for (const enableCookie of enableCookies) {
        const token = enableCookie.name.slice('enable_'.length);
        const candidate = cookiePairs.find(item => item.name === token + 'P');
        if (candidate) { pCookie = candidate; break; }
    }
    if (!pCookie) return null;
    const records = (Array.isArray(writes) ? writes : []).filter(item =>
        item.name === pCookie.name && !item.rejected && !item.deleting);
    const latest = records.length ? records[records.length - 1] : {};
    return {
        name: pCookie.name, value: pCookie.value,
        path: latest.path || '/', domain: latest.domain || '',
        hostOnly: latest.hostOnly !== false, secure: !!latest.secure,
        sameSite: latest.sameSite || '', expires: latest.expires || '',
        maxAge: latest.maxAge == null ? null : latest.maxAge,
        sha256: sha256(pCookie.value), length: pCookie.value.length
    };
}

function cookieSummary(cookieString) {
    const items = String(cookieString || '')
        .split(';')
        .map(item => item.trim())
        .filter(Boolean);

    const names = [];
    const details = [];

    for (const item of items) {
        const index = item.indexOf('=');

        const name = index >= 0
            ? item.slice(0, index)
            : item;

        const value = index >= 0
            ? item.slice(index + 1)
            : '';

        names.push(name);

        details.push({
            name,
            length: value.length,
            hash: sha256(value).slice(0, 16)
        });
    }

    return {
        count: items.length,
        names,
        details,
        hash: sha256(cookieString || '').slice(0, 16)
    };
}


function summarizeSetCookieHeaders(headers) {
    const raw = headers && headers['set-cookie'];
    const items = Array.isArray(raw) ? raw : raw ? [raw] : [];

    return items.map(line => {
        const parts = String(line).split(';');
        const first = (parts.shift() || '').trim();
        const equalIndex = first.indexOf('=');
        const name = equalIndex >= 0 ? first.slice(0, equalIndex).trim() : first;
        const value = equalIndex >= 0 ? first.slice(equalIndex + 1) : '';

        return {
            name,
            valueLength: value.length,
            hash: sha256(value).slice(0, 16),
            attributes: parts.map(part => {
                const index = part.indexOf('=');
                return (index >= 0 ? part.slice(0, index) : part).trim().toLowerCase();
            })
        };
    });
}

function executeChallenge(challenge, wafCode, pageUrl) {
    const cookieContext = createCookieDocument(pageUrl.pathname, pageUrl.hostname, pageUrl.protocol);

    cookieContext.setMeta(
        challenge.tsID,
        challenge.content
    );

    const body = `
        var content = ${JSON.stringify(challenge.content)};
        var tsID = ${JSON.stringify(challenge.tsID)};

        var __timerCalls = [];
        var __timerQueue = [];
        var __timerResults = [];

        var __intervalQueue = [];
        var __intervalResults = [];

        var __cancelledTimers = {};
        var __nextTimerId = 1;

        function null_function() {}

        function __setTimeoutStub(callback, delay) {
            var id = __nextTimerId++;
            var ms = Number(delay) || 0;
                        var args = Array.prototype.slice.call(arguments, 2);

            __timerCalls.push({
                type: 'setTimeout',
                id: id,
                delay: ms,
                callbackType: typeof callback
            });

            __timerQueue.push({
                id: id,
                callback: callback,
                args: args,
                delay: ms
            });

            return id;
        }

        function __setIntervalStub(callback, delay) {
    var id = __nextTimerId++;
    var ms = Number(delay) || 0;
    var args = Array.prototype.slice.call(arguments, 2);

    __timerCalls.push({
        type: 'setInterval',
        id: id,
        delay: ms,
        callbackType: typeof callback
    });

    // 只记录原始回调，不启动真实定时循环。
    __intervalQueue.push({
        id: id,
        callback: callback,
        args: args,
        delay: ms
    });

    return id;
}

        function __clearTimeoutStub(id) {
            __cancelledTimers[id] = true;
        }

        function __clearIntervalStub(id) {
            __cancelledTimers[id] = true;
        }

        function __runZeroDelayTimers() {
            var executed = 0;
            var processed = 0;
            var maxExecutions = 20;

            while (processed < maxExecutions) {
                var index = -1;

                for (var i = 0; i < __timerQueue.length; i++) {
                    var item = __timerQueue[i];

                    if (
                        item.delay === 0 &&
                        !__cancelledTimers[item.id]
                    ) {
                        index = i;
                        break;
                    }
                }

                if (index < 0) {
                    break;
                }

                var timer = __timerQueue.splice(index, 1)[0];
                processed++;

                if (typeof timer.callback !== 'function') {
                    __timerResults.push({
                        id: timer.id,
                        delay: timer.delay,
                        skipped: 'callback 不是函数'
                    });
                    continue;
                }

                __cookieContext.setPhase('timeout#' + timer.id);
                var before = document.cookie;
                var error = null;

                try {
                    timer.callback.apply(globalThis, timer.args);
                } catch (e) {
                    error = String(
                        e && (e.stack || e.message) || e
                    );
                }

                var after = document.cookie;
                __cookieContext.setPhase('post-timeout#' + timer.id);

                __timerResults.push({
                    id: timer.id,
                    delay: timer.delay,
                    cookieChanged: before !== after,
                    cookieBefore: before,
                    cookieAfter: after,
                    error: error
                });

                executed++;
            }

            return {
                executed: executed,
                processed: processed,
                remaining: __timerQueue
                    .filter(function (item) {
                        return !__cancelledTimers[item.id];
                    })
                    .map(function (item) {
                        return {
                            id: item.id,
                            delay: item.delay
                        };
                    }),
                limitReached: processed >= maxExecutions
            };
        }

        function __runIntervalsOnce() {
    var executed = 0;

    // 固定本轮入口时已有的 interval 数量。
    // 回调中新注册的 interval 不在本轮执行。
    var originalCount = __intervalQueue.length;

    for (var i = 0; i < originalCount; i++) {
        var timer = __intervalQueue[i];

        if (__cancelledTimers[timer.id]) {
            continue;
        }

        __cookieContext.setPhase('interval#' + timer.id);
        var before = document.cookie;
        var error = null;

        try {
            if (typeof timer.callback === 'function') {
                timer.callback.apply(globalThis, timer.args);
                executed++;
            }
        } catch (e) {
            error = String(
                e && (e.stack || e.message) || e
            );
        }

        var after = document.cookie;
        __cookieContext.setPhase('post-interval#' + timer.id);

        __intervalResults.push({
            id: timer.id,
            delay: timer.delay,
            cookieChanged: before !== after,
            cookieBefore: before,
            cookieAfter: after,
            error: error
        });
    }

    return {
        originalCount: originalCount,
        executed: executed
    };
}

        delete __dirname;
        delete __filename;

        ActiveXObject = undefined;

        Window = null_function;

        window = self = parent = top = globalThis;

        addEventListener = null_function;
        attachEvent = null_function;

        navigator = {
            userAgent: ${JSON.stringify(UA)}
        };

        HTMLCollection = [];

        HTMLCollection.length = 0;

        div = {
            getElementsByTagName() {
                return HTMLCollection;
            },

            innerHTML: ''
        };

        getAttribute = function () {
            if (arguments[0] === 'r') {
                return 'm';
            }
        };

        meta = {
            content: 'text/html; charset=utf-8',
            http_Equiv: 'Content-Type',
            id: tsID,

            getAttribute: function (arg) {
                if (arg === 'r') {
                    return 'm';
                }
            },

            parentNode: {
                removeChild: function () {}
            }
        };

        metav = {
            id: tsID,
            content: content,
            r: 'm',

            getAttribute: function (arg) {
                if (arg === 'r') {
                    return 'm';
                }
            },

            parentNode: {
                removeChild: null_function
            }
        };

        documentElement = {
            addEventListener: addEventListener
        };

        document = {
            characterSet: 'UTF-8',
            charset: 'UTF-8',

            createElement() {
                if (arguments[0] === 'div') {
                    return div;
                }

                return {};
            },

            getElementsByTagName: function (arg) {
                if (arg === 'script') {
                    return {};
                }

                if (arg === 'base') {
                    return { length: 0 };
                }

                return {};
            },

            documentElement: documentElement,
            addEventListener: addEventListener,
            attachEvent: attachEvent,

            getElementById: function (id) {
                if (id === tsID) {
                    return metav;
                }

                if (id === 'root-hammerhead-shadow-ui') {
                    return null;
                }

                return {};
            },

            appendChild: null_function,
            removeChild: null_function
        };

        Object.defineProperty(document, 'cookie', {
            configurable: true,

            get: function () {
                return __cookieContext.readCookie();
            },

            set: function (value) {
                __cookieContext.writeCookie(value);
            }
        });

        location = {
            href: ${JSON.stringify(pageUrl.href)},
            origin: ${JSON.stringify(pageUrl.origin)},
            protocol: ${JSON.stringify(pageUrl.protocol)},
            host: ${JSON.stringify(pageUrl.host)},
            hostname: ${JSON.stringify(pageUrl.hostname)},
            port: ${JSON.stringify(pageUrl.port)},
            pathname: ${JSON.stringify(pageUrl.pathname)},
            search: ${JSON.stringify(pageUrl.search)},
            hash: ${JSON.stringify(pageUrl.hash)}
        };

        document.location = location;
        document.URL = ${JSON.stringify(pageUrl.href)};
        document.documentURI = ${JSON.stringify(pageUrl.href)};
        document.referrer = '';

        setInterval = __setIntervalStub;
                setTimeout = __setTimeoutStub;
        clearInterval = __clearIntervalStub;
        clearTimeout = __clearTimeoutStub;

        // 第一阶段：商城 HTML 中位于 WAF 之前的真实 inline bootstrap。
        // 此时通常尚无 $_ts.lcd；按页面原始顺序执行，不人为补调 lcd。
        __cookieContext.setPhase('bootstrap');
        ${challenge.preWafCode}

        var __cookieBefore = document.cookie;
        var __entryError = null;

        // 第二阶段：执行商城原始 WAF 外部 JS。
        // 不执行 WAF 之后的商城业务脚本，也不调用登录接口。
        __cookieContext.setPhase('waf-main');
        try {
            ${wafCode}
        } catch (e) {
            __entryError = String(
                e && (e.stack || e.message) || e
            );
        }

        // 第三阶段：仅执行零延迟 setTimeout 回调。
        // setInterval 和非零延迟 timeout 本轮仍不执行。
        var __timerRunSummary = __runZeroDelayTimers();

        var __intervalRunSummary = __runIntervalsOnce();

        __cookieContext.setPhase('final-snapshot');
        var __cookieAfter = document.cookie;

        function getck() {
            return document.cookie;
        }

        return {
            getck: getck,

            tsStateType: typeof globalThis.$_ts,
            tsStateKeys: globalThis.$_ts && typeof globalThis.$_ts === 'object'
                ? Object.keys(globalThis.$_ts)
                : [],
            tsLcdType: globalThis.$_ts
                ? typeof globalThis.$_ts.lcd
                : 'undefined',

            cookieBefore: __cookieBefore,
            cookieAfter: __cookieAfter,

            entryError: __entryError,
            timerCalls: __timerCalls,
            timerResults: __timerResults,
            timerRunSummary: __timerRunSummary,
            intervalResults: __intervalResults,
            intervalRunSummary: __intervalRunSummary
        };
    `;

    let runner;

    try {
        runner = new Function(
            '__cookieContext',
            body
        );
    } catch (e) {
        const fs = require('fs');

        const debugFile =
            '/ql/scripts/189-test/189_mall_waf_generated_body.js';

        fs.writeFileSync(
            debugFile,
            'function __probe(__cookieContext) {\n' +
            body +
            '\n}\n',
            'utf8'
        );

        console.error('\n生成代码编译失败：', e.message);
        console.error('生成代码已保存：', debugFile);
        console.error('请执行：');
        console.error('node --check ' + debugFile);

        throw e;
    }

    const result = runner({
        readCookie: cookieContext.readCookie,

        writeCookie: value => {
            cookieContext.document.cookie = value;
        },
        setPhase: phase => cookieContext.setPhase(phase)
    });

    return {
        result,
        writes: cookieContext.writes,
        reads: cookieContext.reads,
        events: cookieContext.events,
        readCookie: cookieContext.readCookie
    };
}

async function readInputUrl() {
    if (!process.argv.includes('--stdin')) return DEFAULT_PAGE_URL;
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    const value = Buffer.concat(chunks).toString('utf8').trim();
    if (!value) throw new Error('stdin 中没有收到官方生成的 H5 URL');
    return value;
}

async function main() {
    const dynamicOfficialUrl = process.argv.includes('--stdin');
    const inputUrl = await readInputUrl();
    const pageUrl = new URL(inputUrl);

    if (!isAllowedUrl(pageUrl) || pageUrl.pathname !== PAGE_PATH ||
        (dynamicOfficialUrl && !pageUrl.searchParams.get('ticket'))) {
        throw new Error('输入地址不是允许的金豆商城 H5 地址；动态官方模式必须包含本轮 ticket');
    }

    log('START', '中国电信金豆商城 WAF 独立执行探针');
    log('PAGE', pageUrl.origin + pageUrl.pathname + '?参数名=' +
        Array.from(new Set(Array.from(pageUrl.searchParams.keys()))).join(','));
    log('URL SOURCE', dynamicOfficialUrl ? '本轮官方 webView 通过 stdin 传入' : '独立裸 URL 对照模式');
    log('PAGE URL PARAM SUMMARY', JSON.stringify(Array.from(pageUrl.searchParams.entries()).map(([key, value]) => ({
        name: key, valueLength: value.length, hash: sha256(value).slice(0, 16)
    }))));
    log('USER AGENT', UA);

    const page = await requestText(pageUrl.href);

    log('PAGE HTTP', page.status);
    log('PAGE BYTES', Buffer.byteLength(page.body));
    log('PAGE SHA256', sha256(page.body));
    log('PAGE CONTENT-ENCODING', page.headers['content-encoding'] || 'identity');
    log('PAGE HTTP SET-COOKIE', JSON.stringify(summarizeSetCookieHeaders(page.headers)));

    if (page.status !== 200) {
        throw new Error(
            '本轮官方商城页面返回 HTTP ' + page.status + '；停止执行'
        );
    }

    const challenge = extractChallenge(page.body);

    log('SCRIPT COUNT', challenge.scriptCount);
    log('META ID', challenge.tsID);
    log('META CONTENT LENGTH', challenge.content.length);
    log('META CONTENT SHA256', sha256(challenge.content));
    log('NSD', challenge.nsd);
    log('BOOTSTRAP SCRIPT INDEX', challenge.bootstrapIndex);
    log('PRE-WAF SCRIPTS', JSON.stringify(
        challenge.preWafScripts.map(item => ({
            index: item.index,
            codeLength: Buffer.byteLength(item.code, 'utf8'),
            codeSHA256: sha256(item.code)
        }))
    ));
    log('WAF SCRIPT INDEX', challenge.wafIndex);
    log('WAF SRC', challenge.wafSrc);

    const wafUrl = new URL(challenge.wafSrc, page.url).href;
    const waf = await requestText(wafUrl);

    log('WAF HTTP', waf.status);
    log('WAF RAW BYTES', waf.rawBytes);
    log('WAF DECODED BYTES', waf.decodedBytes);
    log('WAF CONTENT-ENCODING', waf.contentEncoding);
    log('WAF HTTP SET-COOKIE', JSON.stringify(summarizeSetCookieHeaders(waf.headers)));
    log('WAF SHA256', sha256(waf.body));

    if (waf.status !== 200) {
        throw new Error('商城 WAF JS 下载失败，HTTP ' + waf.status);
    }

    log('EXECUTE', '按商城真实顺序执行 bootstrap → WAF；跳过全部业务脚本');
    const execution = executeChallenge(challenge, waf.body, pageUrl);

    log('EXECUTION', '执行函数已返回');
    log('$_ts TYPE', execution.result.tsStateType);
    log('$_ts KEYS', JSON.stringify(execution.result.tsStateKeys));
    log('$_ts.lcd TYPE', execution.result.tsLcdType);
    log('COOKIE BEFORE', JSON.stringify(cookieSummary(execution.result.cookieBefore)));
    log('COOKIE AFTER', JSON.stringify(cookieSummary(execution.result.cookieAfter)));
    log('WAF EXECUTION ERROR', execution.result.entryError || '无');
    log('TIMER CALL COUNT', execution.result.timerCalls.length);
    if (execution.result.timerCalls.length) log('TIMER CALLS', JSON.stringify(execution.result.timerCalls));
    log('ZERO-DELAY TIMER SUMMARY', JSON.stringify(execution.result.timerRunSummary));
    log('ZERO-DELAY TIMER RESULTS', JSON.stringify(execution.result.timerResults.map(item => ({
        id: item.id, delay: item.delay, cookieChanged: item.cookieChanged,
        before: item.cookieBefore ? cookieSummary(item.cookieBefore) : null,
        after: item.cookieAfter ? cookieSummary(item.cookieAfter) : null,
        skipped: item.skipped || '', error: item.error || ''
    }))));
    log('INTERVAL EXECUTION SUMMARY', JSON.stringify(execution.result.intervalRunSummary));
    log('INTERVAL EXECUTION RESULTS', JSON.stringify(execution.result.intervalResults.map(item => ({
        id: item.id, delay: item.delay, cookieChanged: item.cookieChanged,
        before: item.cookieBefore ? cookieSummary(item.cookieBefore) : null,
        after: item.cookieAfter ? cookieSummary(item.cookieAfter) : null,
        error: item.error || ''
    }))));
    log('COOKIE WRITE COUNT', execution.writes.length);

    log('COOKIE READ COUNT', execution.reads.length);
    for (let i = 0; i < execution.reads.length; i++) {
        const item = execution.reads[i];
        log('COOKIE READ #' + (i + 1), JSON.stringify({
            count: item.count,
            names: item.names
        }));
        console.log(item.stack);
    }

    log('COOKIE ATTRIBUTE SUMMARY', JSON.stringify(execution.writes.map(item => ({
        name: item.name,
        path: item.path,
        domain: item.domain,
        hostOnly: item.hostOnly,
        expires: item.expires,
        maxAge: item.maxAge,
        secure: item.secure,
        httpOnlyRequested: item.httpOnlyRequested,
        sameSite: item.sameSite,
        priority: item.priority,
        attributes: item.attributes,
        rejected: item.rejected,
        reason: item.reason
    }))));

    for (let i = 0; i < execution.writes.length; i++) {
        const item = execution.writes[i];
        log('COOKIE WRITE #' + (i + 1), JSON.stringify({
            name: item.name, valueLength: item.valueLength, hash: item.hash,
            path: item.path, domain: item.domain, hostOnly: item.hostOnly,
            secure: item.secure, httpOnlyRequested: item.httpOnlyRequested,
            sameSite: item.sameSite, priority: item.priority,
            attributes: item.attributes, deleting: item.deleting,
            rejected: item.rejected, reason: item.reason || ''
        }));
        console.log(item.stack);
    }

    const cookieString = execution.readCookie();
    const summary = cookieSummary(cookieString);

    log('COOKIE EVENT COUNT', execution.events.length);
    for (const event of execution.events) {
        const detail = {
            sequence: event.sequence,
            type: event.type,
            phase: event.phase
        };

        if (event.type === 'read') {
            detail.count = event.count;
            detail.names = event.names;
        } else {
            detail.name = event.name;
            detail.valueLength = event.valueLength;
            detail.hash = event.hash;
            detail.path = event.path;
            detail.domain = event.domain;
            detail.attributes = event.attributes;
            detail.deleting = event.deleting;
            detail.rejected = event.rejected;
            detail.reason = event.reason;
        }

        log('COOKIE EVENT #' + event.sequence, JSON.stringify(detail));
        console.log(event.stack);
    }
    log('FINAL COOKIE COUNT', summary.count);
    log('FINAL COOKIE NAMES', summary.names.join(', ') || '(空)');
    log('FINAL COOKIE SUMMARY', JSON.stringify(summary.details));

    const pCookie = extractGeneratedPCookie(cookieString, execution.writes);

    if (pCookie) {
        log('P COOKIE', '已生成');
        log('P COOKIE NAME', pCookie.name);
        log('P LENGTH', pCookie.length);
        log('P SHA256', pCookie.sha256);
    } else {
        log('P COOKIE', '未生成（未找到与 enable_ 前缀匹配的 P Cookie）');
    }

    log('END', '仅执行商城初始化与 WAF；未执行业务脚本、未发送登录请求、未执行签到或其他业务操作');
}

module.exports = {
    extractChallenge,
    requestText,
    executeChallenge,
    extractGeneratedPCookie,
    sha256
};

if (require.main === module) {
    main().catch(error => {
        console.error('\n执行失败：', error.message);
        console.error(error.stack);
        process.exitCode = 1;
    });
}
