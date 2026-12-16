export const MARKETPLACE_BUILD_ORIGIN = 'https://market.example';
export const MARKETPLACE_LOOPBACK_PORT = 17943;
export const MARKETPLACE_LOOPBACK_ORIGIN = `http://127.0.0.1:${MARKETPLACE_LOOPBACK_PORT}`;

const STAGED_ORIGINS: ReadonlySet<string> = new Set([
  MARKETPLACE_BUILD_ORIGIN,
  MARKETPLACE_LOOPBACK_ORIGIN,
]);

export function marketplaceFixtureRoot(origin?: string): string {
  if (origin !== undefined && !STAGED_ORIGINS.has(origin))
    throw new Error(
      `No staged build exists for ${origin}; add it to globalSetup before use.`,
    );
  const name =
    origin === undefined
      ? 'no-marketplace'
      : Buffer.from(origin).toString('hex');
  return `tests/.marketplace-build/${name}`;
}

export function marketplaceBuildDirectory(origin?: string): string {
  return `${marketplaceFixtureRoot(origin)}/chrome-mv3-dev-market`;
}

export const DEV_MARKET_TEST_EXTENSION = marketplaceBuildDirectory(
  MARKETPLACE_LOOPBACK_ORIGIN,
);
export const DEV_MARKET_WITH_POPUP_PERMISSION = `${DEV_MARKET_TEST_EXTENSION}-popup-permission`;
