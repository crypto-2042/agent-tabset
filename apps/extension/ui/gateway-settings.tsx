import { t } from './i18n.js';
import { AgentSetup } from './agent-setup.js';
import { useAction } from './actions.js';
import type { PanelSend } from './actions.js';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  PanelRequestSchema,
  PanelResponseSchema,
  formatFingerprint,
  parse,
  safeError,
} from '@agent-tabset/protocol';
import type {
  GatewayConnection,
  PairingOffer,
  PanelLiveSnapshot,
} from '@agent-tabset/protocol';
import { ConfirmButton } from './actions.js';
import { agentLabelFromClient } from '../entrypoints/sidepanel/agent-icon.js';

export function connectionLabel(peer: GatewayConnection): string {
  if (peer.connection && peer.status === 'connected')
    return `${t('Connected to')} ${agentLabelFromClient(peer.connection.client)}`;
  return peer.status === 'error'
    ? t('Connection error')
    : t('Waiting for an agent');
}

export function GatewaySettings({
  active,
  snapshot,
  send,
}: {
  active: boolean;
  snapshot: PanelLiveSnapshot | undefined;
  send: PanelSend;
}) {
  const settingsAction = useAction(send);
  const [discovering, setDiscovering] = useState(false);
  const [pairError, setPairError] = useState('');
  // A discovered offer is shown for approval and never committed automatically.
  const [offer, setOffer] = useState<PairingOffer>();
  const autoSearched = useRef(false);
  // Discovery only fetches an offer. Pairing happens when the user clicks Connect, so a
  // Gateway that answers discovery gains nothing by answering. The payload is read
  // from the response directly, since the shared send helper only reports success.
  async function discover(silent = false): Promise<PairingOffer | undefined> {
    if (!silent) {
      setDiscovering(true);
      setPairError('');
      setOffer(undefined);
    }
    try {
      const raw: unknown = await chrome.runtime.sendMessage(
        parse(PanelRequestSchema, { method: 'pairing.discover' }),
      );
      const response = parse(PanelResponseSchema, raw);
      if (!response.ok) {
        if (!silent) setPairError(response.error.message);
        return undefined;
      }
      if (response.pairing) {
        setOffer(response.pairing);
        return response.pairing;
      }
      if (!silent)
        setPairError(
          t(
            'No local Gateway answered on port 17890. Start your MCP client first, then try connecting again.',
          ),
        );
      return undefined;
    } catch (cause) {
      if (!silent) setPairError(safeError(cause).message);
      return undefined;
    } finally {
      if (!silent) setDiscovering(false);
    }
  }
  // fetch() to a loopback HTTP endpoint needs a host permission, unlike the
  // WebSocket bridge which the CSP alone permits. It must come from a click.
  async function allowDiscovery(): Promise<boolean> {
    try {
      const granted = await chrome.permissions.request({
        origins: ['http://127.0.0.1/*'],
      });
      if (!granted)
        setPairError(
          t(
            'Allow access to 127.0.0.1 when Chrome prompts so Settings can reach the local Gateway.',
          ),
        );
      return granted;
    } catch {
      setPairError(
        t('Access to the local pairing port could not be requested.'),
      );
      return false;
    }
  }
  async function findReplacement(): Promise<void> {
    setPairError('');
    setOffer(undefined);
    if (!(await allowDiscovery())) return;
    await discover();
  }
  // Single one-click connect path when unpaired: requests loopback permission if needed,
  // discovers the running local Gateway, and pairs it immediately.
  async function connectLocal(): Promise<void> {
    if (snapshot?.paired) return findReplacement();
    setPairError('');
    setOffer(undefined);
    if (!(await allowDiscovery())) return;
    const found = await discover();
    if (!found) return;
    if (
      await settingsAction.run({
        method: 'panel.configure',
        settings: found.settings,
      })
    )
      setOffer(undefined);
  }
  async function connectOffer(): Promise<void> {
    if (!offer) return;
    setPairError('');
    if (
      await settingsAction.run({
        method: 'panel.configure',
        settings: offer.settings,
      })
    )
      setOffer(undefined);
  }
  // With the loopback grant already present, search on open so an unpaired user can
  // inspect the fingerprint and connect in one click. This never pairs on its own.
  useEffect(() => {
    if (autoSearched.current || !snapshot || snapshot.paired) return;
    autoSearched.current = true;
    void chrome.permissions
      .contains({ origins: ['http://127.0.0.1/*'] })
      .then((granted) => {
        if (granted) void discover(true);
      })
      .catch(() => {});
    // The ref guard prevents a second search when the live snapshot refreshes.
  }, [snapshot]);
  if (!active) return null;
  return (
    <section id="section-gateway" aria-label={t('Gateway')}>
      <h2>{t('Gateway')}</h2>
      {snapshot && !snapshot.paired && <AgentSetup paired={false} />}
      {snapshot?.connections.map((peer) => (
        <GatewayCard
          key={peer.gatewayId}
          peer={peer}
          send={send}
          switching={discovering}
          onSwitch={
            offer
              ? undefined
              : () => {
                  void findReplacement();
                }
          }
        />
      ))}
      {!offer && (!snapshot?.paired || !snapshot.connections.length) && (
        <div class="action-row">
          {!snapshot?.paired ? (
            <button
              class="primary"
              disabled={settingsAction.busy || discovering}
              onClick={() => {
                void connectLocal();
              }}
            >
              {discovering ? t('Connecting…') : t('Connect local Gateway')}
            </button>
          ) : (
            <button
              class="ghost"
              disabled={discovering}
              onClick={() => {
                void findReplacement();
              }}
            >
              {discovering ? t('Searching…') : t('Switch Gateway')}
            </button>
          )}
        </div>
      )}
      {discovering && (
        <p class="settings-status-line">
          {t('Searching for local Gateway on port 17890…')}
        </p>
      )}
      {offer && (
        <article aria-label={t('Pairing offer')}>
          <h3>
            {t('Gateway on port')} {offer.settings.port} {t('· WebSocket')}
          </h3>
          {/* Optional detection aid: a local process could answer discovery in
              place of the real Gateway. Pairing still requires this click. */}
          <p>
            {t('Fingerprint:')}{' '}
            <strong class="fingerprint-chip">
              {formatFingerprint(offer.fingerprint)}
            </strong>
          </p>
          <small>
            {t(
              'Optional check: compare it with the Gateway terminal. Connecting always requires your click.',
            )}
          </small>
          <div class="action-row">
            {!snapshot?.paired ? (
              <button
                class="primary"
                disabled={settingsAction.busy}
                onClick={() => {
                  void connectOffer();
                }}
              >
                {t('Connect local Gateway')}
              </button>
            ) : (
              <ConfirmButton
                label={t('Replace this Gateway')}
                version={offer.settings.secret}
                tone="primary"
                disabled={settingsAction.busy}
                onConfirm={() => {
                  void connectOffer();
                }}
              />
            )}
            <button
              disabled={discovering}
              onClick={() => {
                void findReplacement();
              }}
            >
              {t('Search again')}
            </button>
            <button onClick={() => setOffer(undefined)}>{t('Cancel')}</button>
          </div>
        </article>
      )}
      {pairError && <p role="alert">{pairError}</p>}
      {settingsAction.feedback}
      {snapshot?.paired && <AgentSetup paired />}
    </section>
  );
}
function GatewayCard({
  peer,
  send,
  onSwitch,
  switching,
}: {
  peer: GatewayConnection;
  send: PanelSend;
  onSwitch: (() => void) | undefined;
  switching: boolean;
}) {
  const action = useAction(send);
  const connected = peer.status === 'connected' && peer.connection;
  return (
    <article aria-label={`${t('Gateway')} ${peer.port}`}>
      {action.feedback}
      <div class="settings-card-row">
        <div class="settings-card-info">
          <h3>{connectionLabel(peer)}</h3>
        </div>
        <div class="action-row">
          <button
            class={connected ? 'ghost' : 'primary'}
            disabled={action.busy}
            onClick={() => {
              void action.run({
                method: 'gateway.reconnect',
                id: peer.gatewayId,
              });
            }}
          >
            {t('Reconnect Gateway')}
          </button>
        </div>
      </div>
      <details>
        <summary>{t('Connection details')}</summary>
        <p>
          {t('WebSocket · Port')} {peer.port} · {peer.status}
        </p>
        {peer.connection?.connectionId && (
          <small>{peer.connection.connectionId}</small>
        )}
        <div class="action-row">
          {onSwitch && (
            <button class="ghost" disabled={switching} onClick={onSwitch}>
              {switching ? t('Searching…') : t('Switch Gateway')}
            </button>
          )}
          <ConfirmButton
            label={t('Remove pairing')}
            version={`${peer.gatewayId}:${peer.port}:${peer.status}`}
            tone="ink"
            disabled={action.busy}
            onConfirm={() => {
              void action.run({
                method: 'gateway.remove',
                id: peer.gatewayId,
              });
            }}
          />
        </div>
      </details>
    </article>
  );
}
