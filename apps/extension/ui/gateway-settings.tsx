import { userError } from './recovery.js';
import { language, t } from './i18n.js';
import { AgentSetup } from './agent-setup.js';
import { useAction } from './actions.js';
import type { PanelSend } from './actions.js';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  GatewayDiagnosticRequestSchema,
  GatewayDiagnosticsSchema,
  PanelRequestSchema,
  PanelResponseSchema,
  formatFingerprint,
  parse,
  safeError,
} from '@agent-tabset/protocol';
import type {
  GatewayDiagnostics,
  GatewayConnection,
  PairingOffer,
  PanelLiveSnapshot,
} from '@agent-tabset/protocol';
import { ConfirmButton } from './actions.js';
import {
  AgentIcon,
  agentKindFromClient,
  agentLabelFromClient,
} from '../entrypoints/sidepanel/agent-icon.js';

export function connectionLabel(peer: GatewayConnection): string {
  if (peer.owners && peer.owners.length > 1) return t('Gateway connected');
  if (peer.connection && peer.status === 'connected')
    return `${t('Connected to')} ${agentLabelFromClient(peer.connection.client)}`;
  return peer.status === 'error'
    ? t('Connection error')
    : peer.status === 'connecting'
      ? t('Gateway paired')
      : t('Gateway connected');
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
        if (!silent)
          setPairError(userError(response.error, snapshot?.debugMode));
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
      if (!silent)
        setPairError(userError(safeError(cause), snapshot?.debugMode));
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
      <Diagnostics key={snapshot?.connection} />
      {snapshot && !snapshot.paired && <AgentSetup />}
      {snapshot?.connections.map((peer) => (
        <GatewayCard
          key={peer.gatewayId}
          peer={peer}
          debug={snapshot.debugMode}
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
    </section>
  );
}
function GatewayCard({
  peer,
  debug,
  send,
  onSwitch,
  switching,
}: {
  peer: GatewayConnection;
  debug: boolean;
  send: PanelSend;
  onSwitch: (() => void) | undefined;
  switching: boolean;
}) {
  const action = useAction(send);
  const connected = peer.status === 'connected';
  const client = peer.connection?.client;
  const legacyStats = peer.connection?.stats;
  const rows =
    peer.sessions ??
    (legacyStats
      ? [{ stats: legacyStats, number: 0, type: undefined, busy: false }]
      : []);
  return (
    <article aria-label={`${t('Gateway')} ${peer.port}`}>
      {action.feedback}
      <div class="settings-card-row">
        {client && !peer.sessions && (
          <span
            class="agent-icon"
            data-agent={agentKindFromClient(client)}
            aria-hidden="true"
          >
            <AgentIcon kind={agentKindFromClient(client)} />
          </span>
        )}
        <div class="settings-card-info">
          <h3 class="gateway-name" data-state={peer.status}>
            {connectionLabel(peer)}
          </h3>
          {!peer.connection && !peer.owners?.length && (
            <small>
              {peer.status !== 'error'
                ? t('Start a task in your AI assistant to establish a session.')
                : t('Open your AI assistant to reconnect.')}
            </small>
          )}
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
      {peer.retry && (
        <p role="status">
          {
            {
              switch: t('Assistant switched'),
              closed: t('Connection closed'),
              authentication: t('Authentication failed'),
              transport: t('Transport error'),
            }[peer.retry.cause]
          }{' '}
          · {t('Retry')} {peer.retry.attempts} ·{' '}
          {new Date(peer.retry.next).toLocaleTimeString(language, {
            hour12: false,
          })}
        </p>
      )}
      {peer.sessions && (
        <h3>
          {t('Online agents')} · {rows.length}
        </h3>
      )}
      {rows.map(({ number, type, busy, stats }) => {
        const label = type
          ? agentLabelFromClient({ type }) + ' #' + number
          : t('This connection');
        const kind = type && agentKindFromClient({ type });
        return (
          <section key={number} class="gateway-stats" aria-label={label}>
            <div class="gateway-stats-heading">
              <h4>
                {kind && (
                  <span class="agent-icon" data-agent={kind} aria-hidden="true">
                    <AgentIcon kind={kind} />
                  </span>
                )}
                {label}
                {type && <small> · {busy ? t('In use') : t('Idle')}</small>}
              </h4>
              {stats.lastResponseAt !== undefined && (
                <small>
                  {t('Last response')}{' '}
                  {new Date(stats.lastResponseAt).toLocaleTimeString(language, {
                    hour12: false,
                  })}
                </small>
              )}
            </div>
            <dl>
              <div>
                <dt>{t('Requests')}</dt>
                <dd>{stats.requests}</dd>
              </div>
              <div>
                <dt>{t('Tool calls')}</dt>
                <dd>{stats.toolCalls}</dd>
              </div>
              <div>
                <dt>{t('RPC errors')}</dt>
                <dd data-error={stats.errors > 0}>{stats.errors}</dd>
              </div>
            </dl>
          </section>
        );
      })}
      <dl class="gateway-facts">
        <dt>{t('Local endpoint')} · WebSocket</dt>
        <dd>
          <code>ws://127.0.0.1:{peer.port}</code>
        </dd>
        {debug && (
          <>
            <dt>gatewayId</dt>
            <dd>{peer.gatewayId}</dd>
            {peer.connection && (
              <>
                <dt>connectionId</dt>
                <dd>{peer.connection.connectionId}</dd>
              </>
            )}
          </>
        )}
      </dl>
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
    </article>
  );
}

function Diagnostics() {
  const [report, setReport] = useState<
    GatewayDiagnostics & { checkedAt: number }
  >();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function check() {
    setBusy(true);
    setFailed(false);
    setReport(undefined);
    try {
      const response: unknown = await chrome.runtime.sendMessage(
        parse(GatewayDiagnosticRequestSchema, { method: 'gateway.diagnose' }),
      );
      setReport({
        ...parse(GatewayDiagnosticsSchema, response),
        checkedAt: Date.now(),
      });
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void check();
  }, []);
  const status = report?.status;
  const connected = status === 'authenticated';
  const open = connected || status === 'waiting';
  return (
    <>
      <div class="settings-card-row">
        <h2>{t('Gateway')}</h2>
        {busy && <small>{t('Checking…')}</small>}
      </div>
      {failed && (
        <p role="alert">
          {t(
            'Could not check the extension. Reload Settings and run diagnostics again.',
          )}
        </p>
      )}
      {report && (
        <section
          class="diagnostics"
          aria-label={t('Diagnostic results')}
          role="status"
        >
          <div class="gateway-stats-heading">
            <h3>{t('Diagnostic results')}</h3>
            <small>
              {t('Updated at')}{' '}
              {new Date(report.checkedAt).toLocaleTimeString(language, {
                hour12: false,
              })}
            </small>
          </div>
          <dl>
            <dt>{t('Pairing')}</dt>
            <dd>
              {status === 'unpaired'
                ? t('Not paired')
                : status === 'error'
                  ? t('Check connection')
                  : t('Gateway paired')}
            </dd>
            <dt>{t('Local connection')}</dt>
            <dd>{open ? t('Gateway connected') : t('Not connected')}</dd>
            <dt>{t('AI assistant')}</dt>
            <dd>
              {connected
                ? t('Authenticated')
                : status === 'waiting'
                  ? t('Waiting for a task')
                  : t('Not connected')}
            </dd>
            <dt>{t('Adapter integrity')}</dt>
            <dd>
              {report.damagedAdapters
                ? report.damagedAdapters + ' ' + t('need attention')
                : t('No issues found')}
            </dd>
            <dt>{t('User scripts')}</dt>
            <dd>
              {report.userScriptsAvailable
                ? t('Enabled')
                : report.enabledAdapters
                  ? t('Disabled')
                  : t('Not required')}
            </dd>
          </dl>
          {!connected && (
            <p>
              {status === 'unpaired'
                ? t(
                    'Start your assistant, then select Connect local Gateway below.',
                  )
                : status === 'waiting'
                  ? t(
                      'Start a task in your AI assistant to establish a session.',
                    )
                  : t(
                      'Open your assistant and select Reconnect Gateway below.',
                    )}
            </p>
          )}
          {report.damagedAdapters > 0 && (
            <a href="#section-adapters">{t('Review damaged adapters')}</a>
          )}
          {!report.userScriptsAvailable && report.enabledAdapters > 0 && (
            <button
              class="link-button"
              onClick={() =>
                void chrome.tabs.create({
                  url: 'chrome://extensions/?id=' + chrome.runtime.id,
                })
              }
            >
              {t('Enable Allow User Scripts in Chrome')}
            </button>
          )}
        </section>
      )}
    </>
  );
}
