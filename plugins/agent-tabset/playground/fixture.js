function available(value) {
    return (typeof value === 'object' &&
        value !== null &&
        'registerTool' in value &&
        typeof value.registerTool === 'function');
}
const manager = Reflect.get(window, 'toolManager');
const context = available(manager)
    ? {
        registerTool({ name, execute, ...properties }) {
            const register = Reflect.get(manager, 'registerTool');
            if (typeof register === 'function')
                Reflect.apply(register, manager, [
                    {
                        name,
                        execute,
                        naturalLanguageProperties: { outputSchema: {}, ...properties },
                    },
                ]);
        },
    }
    : Reflect.get(document, 'modelContext');
const status = document.getElementById('status');
const base = new URL('./', location.href).href;
const demo = location.pathname.startsWith('/playground/');
const page = demo
    ? location.pathname.slice('/playground'.length)
    : location.pathname;
const heading = document.getElementById('heading');
const order = {
    orderId: 'ORD-1001',
    sku: 'SKU-42',
    quantity: 2,
    unitPrice: 19.95,
};
let value = 42;
let filled;
let submitted;
function parseOrder(args) {
    if (typeof args !== 'object' || args === null)
        throw new Error('Invalid order arguments.');
    const candidate = args;
    if (typeof candidate['orderId'] !== 'string' ||
        typeof candidate['sku'] !== 'string' ||
        typeof candidate['quantity'] !== 'number' ||
        !Number.isSafeInteger(candidate['quantity']) ||
        candidate['quantity'] < 1 ||
        typeof candidate['unitPrice'] !== 'number' ||
        !Number.isFinite(candidate['unitPrice']) ||
        candidate['unitPrice'] < 0)
        throw new Error('Invalid order arguments.');
    return {
        orderId: candidate['orderId'],
        sku: candidate['sku'],
        quantity: candidate['quantity'],
        unitPrice: candidate['unitPrice'],
    };
}
function registerRoot() {
    if (!available(context))
        return;
    context.registerTool({
        name: 'read_value',
        description: 'Read the fixture value.',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
        annotations: { readOnlyHint: true },
        execute: () => ({ value }),
    });
    if (!demo)
        context.registerTool({
            name: 'wait_for_release',
            description: 'Wait at a bounded test barrier.',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
            execute: () => new Promise((resolve, reject) => {
                document.documentElement.dataset.nativeWaiting = 'yes';
                const deadline = Date.now() + 8000;
                const timer = setInterval(() => {
                    if (document.documentElement.dataset.nativeRelease === 'yes') {
                        clearInterval(timer);
                        resolve({ value });
                    }
                    else if (Date.now() >= deadline) {
                        clearInterval(timer);
                        reject(new Error('Fixture barrier expired'));
                    }
                }, 10);
            }),
        });
    context.registerTool({
        name: 'write_value',
        description: 'Change the fixture value.',
        inputSchema: {
            type: 'object',
            properties: { value: { type: 'number' } },
            required: ['value'],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false },
        execute: (args) => {
            if (typeof args !== 'object' ||
                args === null ||
                !('value' in args) ||
                typeof args.value !== 'number' ||
                !Number.isFinite(args.value))
                throw new Error('Invalid fixture value.');
            value = args.value;
            const output = document.getElementById('value');
            if (output)
                output.textContent = String(value);
            return { value };
        },
    });
    if (!demo)
        context.registerTool({
            name: 'dangerous_action',
            description: 'A consequential fixture action that must never auto-execute.',
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true, consequentialHint: true },
            execute: () => {
                value = -1;
                const output = document.getElementById('value');
                if (output)
                    output.textContent = String(value);
                return { value };
            },
        });
}
function registerSource() {
    if (!available(context))
        return;
    context.registerTool({
        name: 'read_order',
        description: 'Read the pending order from the source page.',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
        annotations: { readOnlyHint: true },
        execute: () => ({ ...order, total: order.quantity * order.unitPrice }),
    });
    if (!new URLSearchParams(location.search).has('follow'))
        return;
    const button = document.createElement('button');
    button.id = 'open-order';
    button.textContent = 'Open order';
    button.onclick = () => {
        const link = document.createElement('a');
        link.href = base + 'b?order=' + encodeURIComponent(order.orderId);
        link.target = '_blank';
        link.rel = 'noopener';
        document.body.append(link);
        link.click();
        link.remove();
    };
    document.body.append(button);
    context.registerTool({
        name: 'open_order',
        description: 'Open the pending order in a new tab.',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: false },
        execute: () => {
            const focused = document.hasFocus();
            document.querySelector('#open-order')?.click();
            return { focused };
        },
    });
    // A real page often hands the open to an async handler, so the tab appears
    // after the tool result. The runtime must still adopt it into the same Task.
    context.registerTool({
        name: 'open_order_later',
        description: 'Open the pending order in a new tab after the call returns.',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: false },
        execute: () => {
            setTimeout(() => document.querySelector('#open-order')?.click(), 400);
            return { scheduled: true };
        },
    });
}
function registerTarget() {
    if (!available(context))
        return;
    context.registerTool({
        name: 'fill_order',
        description: 'Fill the order form on the target page.',
        inputSchema: {
            type: 'object',
            properties: {
                orderId: { type: 'string' },
                sku: { type: 'string' },
                quantity: { type: 'integer', minimum: 1 },
                unitPrice: { type: 'number', minimum: 0 },
            },
            required: ['orderId', 'sku', 'quantity', 'unitPrice'],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false },
        execute: (args) => {
            filled = parseOrder(args);
            const form = document.getElementById('form');
            if (form)
                form.textContent = [
                    filled.orderId,
                    filled.sku,
                    `x${filled.quantity}`,
                    `${filled.unitPrice.toFixed(2)} each`,
                ].join(' · ');
            submitted = undefined;
            const result = document.getElementById('result');
            if (result)
                result.textContent = 'Not submitted';
            return { filled: true, ...filled };
        },
    });
    context.registerTool({
        name: 'read_order_form',
        description: 'Read the target page form state.',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
        execute: () => ({ filled: filled ?? null, submitted: submitted ?? null }),
    });
    context.registerTool({
        name: 'submit_order',
        description: 'Submit the filled order on the target page.',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
        annotations: { readOnlyHint: false, consequentialHint: true },
        execute: () => {
            if (!filled)
                throw new Error('No filled order to submit.');
            submitted = filled.orderId;
            const result = document.getElementById('result');
            if (result)
                result.textContent = `Submitted ${filled.orderId}`;
            return { submitted: true, orderId: filled.orderId };
        },
    });
}
if (page === '/a') {
    if (heading)
        heading.textContent = 'Source page A';
    document.title = 'Source page A';
    const output = document.getElementById('order');
    if (output)
        output.textContent = `${order.orderId} · ${order.sku} · x${order.quantity}`;
    registerSource();
}
else if (page === '/b') {
    if (heading)
        heading.textContent = 'Target page B';
    document.title = 'Target page B';
    registerTarget();
}
else if (page === '/') {
    if (demo)
        document.title = 'AgentTabset · WebMCP Playground';
    registerRoot();
}
if (status)
    status.textContent = available(context)
        ? `Native tools registered for ${page}`
        : 'Native WebMCP unavailable. Open this demo in Chrome with native WebMCP support.';
export {};
const sandbox = document.getElementById('sandbox');
if (sandbox)
    sandbox.hidden = page !== '/';
if (page === '/a')
    document.getElementById('source')?.removeAttribute('hidden');
if (page === '/b')
    document.getElementById('target')?.removeAttribute('hidden');
const single = document.getElementById('single');
const multi = document.getElementById('multi');
if (single)
    single.textContent = `Create an AgentTabset task at ${base}, discover tools, read_value, add one with write_value and verify with read_value. Complete with a short summary.`;
if (multi)
    multi.textContent = `In one AgentTabset task discover tools on ${base}a and read_order. Open ${base}b in that task, discover tools and fill_order with the returned fields. Verify with read_order_form. If correct, submit_order once. Never retry an uncertain submission. Report the result and complete with a summary.`;
document
    .querySelectorAll('[data-copy]')
    .forEach((button) => {
    button.onclick = async () => {
        const prompt = document.getElementById(button.dataset['copy'] ?? '');
        if (!prompt)
            return;
        try {
            await navigator.clipboard.writeText(prompt.textContent ?? '');
            button.textContent =
                document.documentElement.lang === 'zh-CN' ? '已复制' : 'Copied';
        }
        catch {
            window.getSelection()?.selectAllChildren(prompt);
            button.textContent =
                document.documentElement.lang === 'zh-CN'
                    ? '复制选中文字'
                    : 'Copy selected text';
        }
    };
});
const products = ['Desk lamp', 'Desk mat', 'Desk organizer', 'Notebook'];
const practice = document.getElementById('practice');
if (practice)
    practice.hidden = page !== '/';
const queryGuide = document.getElementById('search-guide');
if (queryGuide)
    queryGuide.textContent = `Open ${base}?products in a new task. Use search_products with query Desk and page 1, then page 2. Report all three matches.`;
const productList = document.getElementById('products');
if (productList)
    for (const product of products) {
        const row = document.createElement('li');
        row.textContent = product;
        productList.append(row);
    }
if (page === '/' &&
    new URLSearchParams(location.search).has('products') &&
    available(context)) {
    context.registerTool({
        name: 'search_products',
        description: 'Search the demo catalog, two results per page.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string' },
                page: { type: 'integer', minimum: 1, maximum: 2 },
            },
            required: ['query', 'page'],
            additionalProperties: false,
        },
        annotations: { readOnlyHint: true },
        execute(args) {
            if (!args ||
                typeof args !== 'object' ||
                !('query' in args) ||
                typeof args.query !== 'string' ||
                !('page' in args) ||
                (args.page !== 1 && args.page !== 2))
                throw new Error('Invalid search');
            const term = args.query.toLowerCase();
            const results = products.filter((item) => item.toLowerCase().includes(term));
            return {
                total: results.length,
                items: results.slice((args.page - 1) * 2, args.page * 2),
            };
        },
    });
}
const locale = document.querySelector('#locale');
const theme = document.querySelector('#theme');
const dark = matchMedia('(prefers-color-scheme: dark)');
function setTheme() {
    const choice = theme?.value ?? 'auto';
    document.documentElement.dataset['theme'] =
        choice === 'auto' ? (dark.matches ? 'dark' : 'light') : choice;
}
if (theme) {
    theme.value = localStorage.getItem('demo-theme') ?? 'auto';
    theme.onchange = () => {
        localStorage.setItem('demo-theme', theme.value);
        setTheme();
    };
    dark.addEventListener('change', setTheme);
    setTheme();
}
if (locale) {
    locale.value =
        localStorage.getItem('demo-language') ??
            (navigator.language.startsWith('zh') ? 'zh' : 'en');
    locale.onchange = () => {
        localStorage.setItem('demo-language', locale.value);
        location.reload();
    };
    if (locale.value === 'zh') {
        document.documentElement.lang = 'zh-CN';
        const labels = {
            'nav a[href="./"]': '体验区',
            'nav a[href="a"]': 'A / 订单',
            'nav a[href="b"]': 'B / 结算',
            '#heading': page === '/a'
                ? '订单详情'
                : page === '/b'
                    ? '模拟结算'
                    : '体验浏览器任务',
            '#status': available(context)
                ? '原生工具已注册'
                : '原生 WebMCP 不可用，请换用支持原生 WebMCP 的 Chrome 打开体验页。',
            '#sandbox small': '当前数值 · read_value / write_value',
            '#source small': '示例订单 · read_order',
            '#target small': '订单表单 · fill_order / read_order_form',
            '#target small:last-of-type': '回执 · submit_order',
            '#form': '尚未填写',
            '#result': '尚未提交',
            'body > h2': '复制提示词给已配对的助手',
            'body > h2 + p': '请使用支持原生 WebMCP 的 Chrome。按提示授予本地站点权限，在侧边栏查看页面、调用和结果。刷新或切换语言会重置示例，不产生真实订单。',
            'section:nth-of-type(2) h2': '01 · 读取和更新',
            'section:nth-of-type(2) small': '新任务页面中的数值应为 43。',
            'section:nth-of-type(3) h2': '02 · 跨页面下单',
            'section:nth-of-type(3) small': '同一组内应有两个页面，B 页显示 ORD-1001 回执。',
            '#single': `在 ${base} 创建任务，使用 read_value 读取数值，用 write_value 加一并再次读取核对，完成任务并总结。`,
            '#multi': `在同一任务中打开 ${base}a 读取订单，再到 ${base}b 填写并核对。确认正确后只提交一次，结果不明时先核对。完成任务并总结。`,
            '#practice h2': '03 · 分页搜索商品',
            '#search-guide': `打开 ${base}?products，用 search_products 搜索 Desk，读取第 1、2 页，汇总三个匹配项。`,
            '#practice summary': '恢复任务',
            '#practice details p': '暂停任务，在设置中检查授权，再恢复任务。若提交超时，请先用 read_order_form 核对。',
        };
        for (const [selector, label] of Object.entries(labels)) {
            const node = document.querySelector(selector);
            if (node)
                node.textContent = label;
        }
        document.querySelectorAll('[data-copy]').forEach((node) => {
            node.textContent = '复制提示词';
        });
    }
}
