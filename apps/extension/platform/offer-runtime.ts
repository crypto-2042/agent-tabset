// Replaced at build time by Vite `define` in `wxt.config.ts`. Always empty/false in
// fixtures without a Marketplace and unit tests unless configured explicitly at build time.
declare const __AGENT_TABSET_OFFER_ORIGIN__: string | undefined;
declare const __AGENT_TABSET_LOOPBACK_OFFER__: boolean | undefined;

export function configuredOfferOrigin(): string {
  return typeof __AGENT_TABSET_OFFER_ORIGIN__ === 'string'
    ? __AGENT_TABSET_OFFER_ORIGIN__
    : '';
}

export function isLoopbackOfferBuild(): boolean {
  return (
    typeof __AGENT_TABSET_LOOPBACK_OFFER__ === 'boolean' &&
    __AGENT_TABSET_LOOPBACK_OFFER__
  );
}
