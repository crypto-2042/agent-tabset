const repository = () => {
  const name = document.querySelector(
    'meta[name="octolytics-dimension-repository_nwo"]',
  )?.content;
  if (
    !name ||
    !/^[\w.-]+\/[\w.-]+$/.test(name) ||
    '/' + name.toLowerCase() !== location.pathname.toLowerCase()
  )
    throw new Error('Expected a repository root');
  return name;
};
toolManager.registerTool({
  name: 'read_repository',
  execute: () => ({
    name: repository(),
    description:
      document
        .querySelector('meta[name="description"]')
        ?.content?.slice(0, 500) ?? null,
  }),
});
toolManager.registerTool({
  name: 'repository_api',
  execute: async (_, { signal }) => {
    const name = repository();
    const response = await fetch('/' + name + '/branches', {
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal,
    });
    if (!response.ok) return { status: response.status };
    const { payload } = await response.json();
    const defaultBranch = payload?.branches?.default?.name;
    const active = payload?.branches?.active;
    if (typeof defaultBranch !== 'string' || !Array.isArray(active))
      throw new Error('Unexpected branch data');
    return { name, defaultBranch, activeBranches: active.length };
  },
});
toolManager.registerTool({
  name: 'show_branches',
  execute: async () => {
    repository();
    const picker = document.querySelector(
      'button[data-telemetry-action="code_view.ref_selector.open"]',
    );
    if (!picker) throw new Error('Branch picker unavailable');
    if (picker.getAttribute('aria-expanded') !== 'true') picker.click();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    return { expanded: picker.getAttribute('aria-expanded') === 'true' };
  },
});
toolManager.registerTool({
  name: 'open_issues_tab',
  execute: () => {
    const expected = location.origin + '/' + repository() + '/issues';
    const link = Array.from(document.links).find(
      (a) => a instanceof HTMLAnchorElement && a.href === expected,
    );
    if (!link) throw new Error('Missing Issues link');
    const target = link.getAttribute('target');
    try {
      link.target = '_blank';
      link.click();
    } finally {
      if (target === null) link.removeAttribute('target');
      else link.setAttribute('target', target);
    }
    return { clicked: true };
  },
});
