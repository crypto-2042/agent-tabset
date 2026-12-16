import {
  ADAPTER_OFFER_FETCH_TIMEOUT_MS,
  ADAPTER_OFFER_PAGE_TIMEOUT_MS,
  AdapterStatusResponseSchema,
  MAX_ADAPTER_PACKAGE_BYTES,
  MAX_OFFER_IN_FLIGHT,
  MAX_PENDING_OFFERS,
  OFFER_MIN_INTERVAL_MS,
  OFFER_TTL_MS,
  adapterDigests,
  parse,
  parseAdapterBundle,
  parseAdapterPackageUrl,
  parseMarketplaceDetailUrl,
  RuntimeFailure,
} from '@agent-tabset/protocol';
import type { AdapterId } from '@agent-tabset/domain';
import type {
  AdapterOffer,
  AdapterOfferFailureCode,
  AdapterPackage,
  AdapterProvenance,
  AdapterStatusResponse,
  InstalledAdapterStatus,
} from '@agent-tabset/protocol';

// The network, clock and permission edges the offer pipeline needs, as ports so the
// state machine can be driven deterministically in tests. Everything privileged stays
// in the caller that supplies them.
export interface OfferPorts {
  // Resolves only for an exact configured marketplace origin. A pattern that is not a
  // URL, or a pattern for another host, grants nothing.
  isAllowedSource(origin: string): boolean;
  // Reads the current Chrome grant for the marketplace origin. This never requests it:
  // an external message is not a user gesture, so it can only observe.
  hasDownloadPermission(origin: string): Promise<boolean>;
  fetch(url: string, init: RequestInit): Promise<Response>;
  now(): number;
  // Explicit opt-in for local loopback development builds only; defaults to false.
  allowLoopback?: boolean;
}

export interface PendingOffer {
  offerId: string;
  pack: AdapterPackage;
  sourceDigest: string;
  packageDigest: string;
  provenance: AdapterProvenance & { kind: 'marketplace' };
  expiresAt: number;
  // Monotonic deadline; expiresAt is only the wall-clock projection the UI shows.
  deadline: number;
}

export interface OfferReview {
  reviewId: string;
  offerId: string;
  expiresAt: number;
  pack: AdapterPackage;
  sourceDigest: string;
  packageDigest: string;
  provenance: AdapterProvenance & { kind: 'marketplace' };
  before: { revision: string; packageDigest: string; enabled: boolean } | null;
}

export const ADAPTER_OFFER_ERROR_CODES: readonly AdapterOfferFailureCode[] = [
  'INVALID_ARGUMENT',
  'ADAPTER_OFFER_REJECTED',
  'HOST_PERMISSION_REQUIRED',
  'ADAPTER_OFFER_BUSY',
  'ADAPTER_OFFER_RATE_LIMITED',
  'REQUEST_TIMEOUT',
  'ADAPTER_INTEGRITY_FAILED',
  'INTERNAL_ERROR',
];

// Maps an internal failure onto the closed set a page may observe. Anything not on the
// list becomes INTERNAL_ERROR so no unclassified path can invent a new external code.
export function offerFailureCode(error: unknown): AdapterOfferFailureCode {
  const code = error instanceof RuntimeFailure ? error.code : 'INTERNAL_ERROR';
  return (ADAPTER_OFFER_ERROR_CODES as readonly string[]).includes(code)
    ? (code as AdapterOfferFailureCode)
    : 'INTERNAL_ERROR';
}

// A staged download: exactly one in flight and one awaiting review across the worker.
// Nothing here is persisted; a worker restart drops every offer and review identity, and
// the local installation record remains the only durable fact.
export class OfferPipeline {
  private readonly allowedSources: string[] = [];
  private inFlight = false;
  private pending: PendingOffer | undefined;
  private review: OfferReview | undefined;
  private nextDownloadAt = 0;
  // Reuse verified bytes only until the next download is allowed. No review survives.
  private closed: PendingOffer | undefined;
  constructor(private readonly ports: OfferPorts) {}

  // Sources come from the build configuration, so acceptance has one source of truth and
  // cannot drift from the manifest and CSP the same value derived.
  allowSources(origins: readonly string[]): void {
    this.allowedSources.length = 0;
    for (const origin of origins) this.allowedSources.push(origin);
  }
  allowedSource(origin: string): boolean {
    return this.allowedSources.includes(origin);
  }
  allowedOrigins(): readonly string[] {
    return this.allowedSources;
  }

  // Reads the current state and drops anything that has expired. Every read and every
  // operation goes through here, so an expired offer is gone before anyone can act on it.
  current(): PendingOffer | undefined {
    this.sweep();
    return this.pending;
  }
  currentReview(): OfferReview | undefined {
    this.sweep();
    return this.review;
  }
  private sweep(): void {
    const now = this.ports.now();
    if (
      this.closed &&
      (this.closed.deadline <= now || this.nextDownloadAt <= now)
    )
      this.closed = undefined;
    if (this.pending !== undefined && this.pending.deadline <= now) {
      this.pending = undefined;
      this.review = undefined;
    }
  }
  // The interval starts when a download actually begins and is never refunded, so a
  // failing source cannot be retried in a tight loop.
  private rateLimited(): boolean {
    return this.ports.now() < this.nextDownloadAt;
  }
  private busy(): boolean {
    return (
      this.inFlight || this.pending !== undefined || this.review !== undefined
    );
  }

  // Accepts an offer from an already-validated sender. Order is fixed and each gate is
  // checked against live state: envelope (by the caller) -> sender/URL -> permission ->
  // occupancy -> rate limit -> download.
  async accept(input: {
    offer: AdapterOffer;
    origin: string;
  }): Promise<{ offerId: string; name: string }> {
    const startedAt = this.ports.now();
    if (!this.allowedSource(input.origin))
      throw new RuntimeFailure('ADAPTER_OFFER_REJECTED');
    const target = parseAdapterPackageUrl(input.origin, input.offer.url, {
      allowLoopback: this.ports.allowLoopback === true,
    });
    // The sender may be allowed while the URL points somewhere else entirely; a page
    // cannot use its own origin to fetch an arbitrary address.
    if (!target) throw new RuntimeFailure('ADAPTER_OFFER_REJECTED');
    if (!(await this.ports.hasDownloadPermission(input.origin)))
      throw new RuntimeFailure('HOST_PERMISSION_REQUIRED');
    this.sweep();
    if (this.busy()) throw new RuntimeFailure('ADAPTER_OFFER_BUSY');
    if (this.rateLimited() && !this.closed)
      throw new RuntimeFailure('ADAPTER_OFFER_RATE_LIMITED');
    const previous = this.closed;
    this.closed = undefined;
    if (
      previous?.provenance.origin === input.origin &&
      previous.provenance.packagePath === target.packagePath
    ) {
      const offerId = crypto.randomUUID();
      this.pending = { ...previous, offerId };
      return { offerId, name: previous.pack.manifest.name };
    }
    this.inFlight = true;
    try {
      // A different package after a user close reserves the single slot while
      // respecting the existing per-source interval and the caller's deadline.
      if (previous) {
        await new Promise<void>((resolve) =>
          setTimeout(
            resolve,
            Math.ceil(this.nextDownloadAt - this.ports.now()),
          ),
        );
        if (!(await this.ports.hasDownloadPermission(input.origin)))
          throw new RuntimeFailure('HOST_PERMISSION_REQUIRED');
        if (this.rateLimited())
          throw new RuntimeFailure('ADAPTER_OFFER_RATE_LIMITED');
      }
      const timeout = Math.min(
        ADAPTER_OFFER_FETCH_TIMEOUT_MS,
        ADAPTER_OFFER_PAGE_TIMEOUT_MS - 1000 - (this.ports.now() - startedAt),
      );
      if (timeout <= 0) throw new RuntimeFailure('REQUEST_TIMEOUT');
      this.nextDownloadAt = this.ports.now() + OFFER_MIN_INTERVAL_MS;
      const downloaded = await this.download(input.origin, target, timeout);
      // A download that finished after its deadline, after the grant was revoked, or
      // after a restart can never become a new pending item.
      if (!(await this.ports.hasDownloadPermission(input.origin)))
        throw new RuntimeFailure('HOST_PERMISSION_REQUIRED');
      const offerId = crypto.randomUUID();
      const deadline = this.ports.now() + OFFER_TTL_MS;
      this.pending = {
        offerId,
        pack: downloaded.pack,
        sourceDigest: downloaded.sourceDigest,
        packageDigest: downloaded.packageDigest,
        provenance: {
          kind: 'marketplace',
          origin: input.origin,
          packagePath: target.packagePath,
        },
        expiresAt: Date.now() + OFFER_TTL_MS,
        deadline,
      };
      this.review = undefined;
      return { offerId, name: downloaded.pack.manifest.name };
    } finally {
      this.inFlight = false;
    }
  }

  private async download(
    origin: string,
    target: {
      packagePath: string;
      adapterId: string;
      version: string;
      packageDigest: string;
    },
    timeout: number,
  ): Promise<{
    pack: AdapterPackage;
    sourceDigest: string;
    packageDigest: string;
  }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await this.ports.fetch(
        `${origin}${target.packagePath}`,
        {
          // No credentials, no cache and no redirects: the download carries no identity
          // or task information and cannot be bounced to another origin.
          redirect: 'error',
          credentials: 'omit',
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
          signal: controller.signal,
        },
      );
      if (response.status !== 200)
        throw new RuntimeFailure('ADAPTER_OFFER_REJECTED');
      if (response.type === 'opaque')
        throw new RuntimeFailure('ADAPTER_OFFER_REJECTED');
      const contentType = (
        response.headers.get('content-type') ?? ''
      ).toLowerCase();
      if (!/^application\/json\s*(;\s*charset=utf-8\s*)?$/.test(contentType))
        throw new RuntimeFailure('INVALID_ARGUMENT');
      // A declared length can only refuse early; a missing one is never assumed zero.
      const declared = response.headers.get('content-length');
      if (declared !== null) {
        if (!/^[0-9]+$/.test(declared.trim()))
          throw new RuntimeFailure('INVALID_ARGUMENT');
        if (Number(declared) > MAX_ADAPTER_PACKAGE_BYTES)
          throw new RuntimeFailure('INVALID_ARGUMENT');
      }
      const text = await this.readBounded(response);
      const pack = parseAdapterBundle(text);
      // The package must be the one the path names. The digest in the path is content
      // addressing, not a signature: it proves the bytes match the requested address.
      if (
        pack.manifest.id !== target.adapterId ||
        pack.manifest.version !== target.version
      )
        throw new RuntimeFailure('ADAPTER_INTEGRITY_FAILED');
      const hashes = await adapterDigests(pack);
      if (hashes.packageDigest !== target.packageDigest)
        throw new RuntimeFailure('ADAPTER_INTEGRITY_FAILED');
      // A parse or digest that overran the budget is a timeout, not a success.
      if (controller.signal.aborted)
        throw new RuntimeFailure('REQUEST_TIMEOUT');
      return { pack, ...hashes };
    } catch (error) {
      if (error instanceof RuntimeFailure) throw error;
      if (controller.signal.aborted)
        throw new RuntimeFailure('REQUEST_TIMEOUT');
      throw new RuntimeFailure('ADAPTER_OFFER_REJECTED');
    } finally {
      clearTimeout(timer);
    }
  }

  // Streams the body with a running byte count and a fatal UTF-8 decoder. A missing
  // Content-Length therefore cannot let an oversized body allocate, and invalid or
  // truncated sequences are refused instead of being replaced.
  private async readBounded(response: Response): Promise<string> {
    const body = response.body;
    if (!body) {
      const text = await response.text();
      if (new TextEncoder().encode(text).byteLength > MAX_ADAPTER_PACKAGE_BYTES)
        throw new RuntimeFailure('INVALID_ARGUMENT');
      return this.decode(text);
    }
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let bytes = 0;
    let text = '';
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > MAX_ADAPTER_PACKAGE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new RuntimeFailure('INVALID_ARGUMENT');
        }
        text += decoder.decode(chunk.value, { stream: true });
      }
      text += decoder.decode();
      return this.decode(text);
    } catch (error) {
      await reader.cancel().catch(() => {});
      if (error instanceof RuntimeFailure) throw error;
      if (error instanceof TypeError)
        throw new RuntimeFailure('INVALID_ARGUMENT');
      throw new RuntimeFailure('ADAPTER_OFFER_REJECTED');
    }
  }
  private decode(text: string): string {
    // The non-streaming fallback still refuses a BOM instead of silently dropping it.
    if (text.startsWith('\ufeff')) throw new RuntimeFailure('INVALID_ARGUMENT');
    return text;
  }

  // Binds the staged package to the installation state read at this moment. A second
  // review of the same offer replaces the review identity without extending the offer.
  review_(offerId: string, before: OfferReview['before']): OfferReview {
    const pending = this.current();
    if (pending?.offerId !== offerId)
      throw new RuntimeFailure('ADAPTER_OFFER_EXPIRED');
    const review: OfferReview = {
      reviewId: crypto.randomUUID(),
      offerId: pending.offerId,
      expiresAt: pending.expiresAt,
      pack: pending.pack,
      sourceDigest: pending.sourceDigest,
      packageDigest: pending.packageDigest,
      provenance: pending.provenance,
      before,
    };
    this.review = review;
    return review;
  }
  // Consumes the review identity. A repeated commit finds nothing to consume and is
  // reported as expired rather than replayed.
  takeReview(reviewId: string): OfferReview {
    const review = this.currentReview();
    if (review?.reviewId !== reviewId)
      throw new RuntimeFailure('ADAPTER_OFFER_EXPIRED');
    this.review = undefined;
    return review;
  }
  // Restores the staged offer for another review after a pre-commit failure. The
  // original review identity stays consumed.
  keepPendingAfterFailure(review: OfferReview): void {
    // The offer itself is untouched; only its derived review is invalidated.
    if (this.current()?.offerId === review.offerId) this.review = undefined;
  }
  closeReview(offerId: string): boolean {
    const current = this.current();
    if (current?.offerId !== offerId) return false;
    if (this.rateLimited()) this.closed = current;
    return this.dismiss(offerId);
  }
  // Dismissing an offer that is already gone is a no-op success; dismissing one offer
  // never touches another. A commit that was already admitted is unaffected because it
  // holds its own snapshot.
  dismiss(offerId: string): boolean {
    const pending = this.pending;
    if (pending?.offerId !== offerId) return false;
    this.pending = undefined;
    this.review = undefined;
    return true;
  }
  clear(): void {
    this.closed = undefined;
    this.pending = undefined;
    this.review = undefined;
  }
  // True while the download slot, the pending slot or a review is occupied.
  occupied(): boolean {
    this.sweep();
    return this.busy();
  }
  limits(): { inFlight: number; pending: number } {
    return { inFlight: MAX_OFFER_IN_FLIGHT, pending: MAX_PENDING_OFFERS };
  }
}

// Answers a marketplace adapter detail page's read-only status query for its own single
// adapterId. The worker derives the page's adapterId from Chrome's authoritative
// sender.url and refuses any query whose adapterId does not match the detail route,
// preventing bulk enumeration of installed adapters from non-detail pages.
export async function queryMarketplaceAdapterStatus(input: {
  isAllowedSource(origin: string): boolean;
  senderOrigin: string;
  senderUrl: string;
  adapterId: AdapterId;
  extensionVersion: string;
  hasDownloadPermission(origin: string): Promise<boolean>;
  findInstalled(
    adapterId: AdapterId,
  ): Promise<InstalledAdapterStatus | undefined>;
  allowLoopback?: boolean;
}): Promise<AdapterStatusResponse> {
  if (!input.isAllowedSource(input.senderOrigin))
    return { ok: false, code: 'ADAPTER_OFFER_REJECTED' };
  const detail = parseMarketplaceDetailUrl(
    input.senderOrigin,
    input.senderUrl,
    { allowLoopback: input.allowLoopback === true },
  );
  if (detail?.adapterId !== input.adapterId)
    return { ok: false, code: 'ADAPTER_OFFER_REJECTED' };
  const [downloadPermission, installed] = await Promise.all([
    input.hasDownloadPermission(input.senderOrigin),
    input.findInstalled(input.adapterId),
  ]);
  return parse(AdapterStatusResponseSchema, {
    ok: true,
    extensionVersion: input.extensionVersion,
    downloadPermission,
    installed: installed ?? null,
  });
}
