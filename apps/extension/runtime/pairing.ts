import {
  PAIRING_DISCOVERY_PATH,
  PAIRING_DISCOVERY_PORT,
  PairingAnswerSchema,
  PairingOfferSchema,
  parse,
  RuntimeFailure,
  safeParse,
} from '@agent-tabset/protocol';
import type { PairingOffer } from '@agent-tabset/protocol';

// Finds a Gateway that is waiting to pair. The Gateway listens on a fixed loopback
// port; the extension announces its identity and receives a one-time token, which it
// then redeems itself. The extension only ever *fetches*, so a local process cannot
// push settings into trusted storage. Discovery grants nothing: the panel shows the
// offer and the user approves it.
const PAIRING_FETCH_TIMEOUT_MS = 4000;

export class PairingDiscovery {
  constructor(private readonly discoveryPort = PAIRING_DISCOVERY_PORT) {}

  async find(extensionId: string): Promise<PairingOffer> {
    let answer: unknown;
    try {
      const response = await fetch(
        `http://127.0.0.1:${this.discoveryPort}${PAIRING_DISCOVERY_PATH}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ extensionId }),
          cache: 'no-store',
          redirect: 'error',
          credentials: 'omit',
          signal: AbortSignal.timeout(PAIRING_FETCH_TIMEOUT_MS),
        },
      );
      if (response.status === 409)
        throw new RuntimeFailure('GATEWAY_EXTENSION_MISMATCH');
      if (!response.ok) throw new RuntimeFailure('GATEWAY_DISCOVERY_FAILED');
      answer = await response.json();
    } catch (error) {
      if (error instanceof RuntimeFailure) throw error;
      throw new RuntimeFailure('GATEWAY_DISCOVERY_FAILED');
    }
    const parsed = safeParse(PairingAnswerSchema, answer);
    if (!parsed.success) throw new RuntimeFailure('GATEWAY_DISCOVERY_FAILED');
    return this.redeem(parsed.output.port, parsed.output.token);
  }

  // The token is single-use and short-lived; redeeming it is the only way to obtain
  // the settings, and the value is validated before it is shown to the user.
  private async redeem(port: number, token: string): Promise<PairingOffer> {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/pair/${token}`, {
        cache: 'no-store',
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(PAIRING_FETCH_TIMEOUT_MS),
      });
      if (!response.ok) throw new RuntimeFailure('PAIRING_OFFER_EXPIRED');
      return parse(PairingOfferSchema, await response.json());
    } catch (error) {
      if (error instanceof RuntimeFailure) throw error;
      throw new RuntimeFailure('GATEWAY_DISCOVERY_FAILED');
    }
  }
}
