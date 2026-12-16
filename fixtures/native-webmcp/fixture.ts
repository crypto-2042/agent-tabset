interface Registration {
  registerTool(tool: {
    name: string;
    description: string;
    inputSchema: object;
    annotations: { readOnlyHint?: boolean; consequentialHint?: boolean };
    execute: (args: unknown) => unknown;
  }): void;
}
function available(value: unknown): value is Registration {
  return (
    typeof value === 'object' &&
    value !== null &&
    'registerTool' in value &&
    typeof value.registerTool === 'function'
  );
}
const manager: unknown = Reflect.get(window, 'toolManager');
const context: unknown = available(manager)
  ? {
      registerTool({
        name,
        execute,
        ...properties
      }: Parameters<Registration['registerTool']>[0]) {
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
const page = location.pathname;
const heading = document.getElementById('heading');

interface Order {
  orderId: string;
  sku: string;
  quantity: number;
  unitPrice: number;
}

const order: Order = {
  orderId: 'ORD-1001',
  sku: 'SKU-42',
  quantity: 2,
  unitPrice: 19.95,
};
let value = 42;
let filled: Order | undefined;
let submitted: string | undefined;

function parseOrder(args: unknown): Order {
  if (typeof args !== 'object' || args === null)
    throw new Error('Invalid order arguments.');
  const candidate = args as Record<string, unknown>;
  if (
    typeof candidate['orderId'] !== 'string' ||
    typeof candidate['sku'] !== 'string' ||
    typeof candidate['quantity'] !== 'number' ||
    !Number.isSafeInteger(candidate['quantity']) ||
    candidate['quantity'] < 1 ||
    typeof candidate['unitPrice'] !== 'number' ||
    !Number.isFinite(candidate['unitPrice']) ||
    candidate['unitPrice'] < 0
  )
    throw new Error('Invalid order arguments.');
  return {
    orderId: candidate['orderId'],
    sku: candidate['sku'],
    quantity: candidate['quantity'],
    unitPrice: candidate['unitPrice'],
  };
}

function registerRoot(): void {
  if (!available(context)) return;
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
  context.registerTool({
    name: 'wait_for_release',
    description: 'Wait at a bounded test barrier.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    execute: () =>
      new Promise((resolve, reject) => {
        document.documentElement.dataset.nativeWaiting = 'yes';
        const deadline = Date.now() + 8000;
        const timer = setInterval(() => {
          if (document.documentElement.dataset.nativeRelease === 'yes') {
            clearInterval(timer);
            resolve({ value });
          } else if (Date.now() >= deadline) {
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
      if (
        typeof args !== 'object' ||
        args === null ||
        !('value' in args) ||
        typeof args.value !== 'number' ||
        !Number.isFinite(args.value)
      )
        throw new Error('Invalid fixture value.');
      value = args.value;
      const output = document.getElementById('value');
      if (output) output.textContent = String(value);
      return { value };
    },
  });
  context.registerTool({
    name: 'dangerous_action',
    description: 'A consequential fixture action that must never auto-execute.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, consequentialHint: true },
    execute: () => {
      value = -1;
      const output = document.getElementById('value');
      if (output) output.textContent = String(value);
      return { value };
    },
  });
}

function registerSource(): void {
  if (!available(context)) return;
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
  if (!new URLSearchParams(location.search).has('follow')) return;
  const button = document.createElement('button');
  button.id = 'open-order';
  button.textContent = 'Open order';
  button.onclick = () => {
    const link = document.createElement('a');
    link.href = '/b?order=' + encodeURIComponent(order.orderId);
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
      document.querySelector<HTMLButtonElement>('#open-order')?.click();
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
      setTimeout(
        () => document.querySelector<HTMLButtonElement>('#open-order')?.click(),
        400,
      );
      return { scheduled: true };
    },
  });
}

function registerTarget(): void {
  if (!available(context)) return;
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
      if (result) result.textContent = 'Not submitted';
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
      if (!filled) throw new Error('No filled order to submit.');
      submitted = filled.orderId;
      const result = document.getElementById('result');
      if (result) result.textContent = `Submitted ${filled.orderId}`;
      return { submitted: true, orderId: filled.orderId };
    },
  });
}

if (page === '/a') {
  if (heading) heading.textContent = 'Source page A';
  document.title = 'Source page A';
  const output = document.getElementById('order');
  if (output)
    output.textContent = `${order.orderId} · ${order.sku} · x${order.quantity}`;
  registerSource();
} else if (page === '/b') {
  if (heading) heading.textContent = 'Target page B';
  document.title = 'Target page B';
  registerTarget();
} else if (page === '/') {
  registerRoot();
}
if (status)
  status.textContent = available(context)
    ? `Native tools registered for ${page}`
    : 'Native WebMCP unavailable';
export {};
