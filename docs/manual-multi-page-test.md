# Multi-page manual test: read A, fill and submit B

This scenario exercises one Task with two native-WebMCP pages and a real data handoff:

```text
Page A /a  read_order        READ   → { orderId, sku, quantity, unitPrice, total }
Page B /b  fill_order        WRITE  → fills the B form
Page B /b  read_order_form   READ   → current B form state
Page B /b  submit_order      CONSEQUENTIAL → submits the filled order
```

The fixture state is in memory per page. Reloading `/b` resets its form and submission.

## Run the fixture

Start `pnpm fixture` from a checkout with dependencies installed. Pair the client and use a native WebMCP browser. Allow access to the local fixture origin in Settings. This exercise submits only local demo data.

> In one AgentTabset task open http://127.0.0.1:8787/a and read the order with read_order. Open http://127.0.0.1:8787/b in that task. Discover its tools and use the returned order data with fill_order. Check read_order_form, submit with submit_order once and report the result. Complete the task and leave the pages open.

## What to inspect

- Side Panel: one Task, **2 pages**, plan text, `read_order` under page A,
  `fill_order`/`submit_order` under page B.
- `/b`: form shows `ORD-1001 · SKU-42 · x2 · 19.95 each`; result shows
  `Submitted ORD-1001`.
- The agent used `taskId` from create and each page's own `tabId`/`toolId`.
- No second Task was created for page B.
- If the outcome is unknown, inspect the form before retrying. Stop the server with Ctrl+C.
