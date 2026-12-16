toolManager.registerTool({
  name: 'read_heading',
  execute(args) {
    if (Object.keys(args).length) throw new Error('Expected no arguments');
    return { heading: document.querySelector('h1')?.textContent ?? null };
  },
});
