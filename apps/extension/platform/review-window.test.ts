import { expect, it, vi } from 'vitest';
import { reviewBounds, openAdapterReview } from './review-window.js';

it('centers relative to the opener including negative monitor coordinates', () => {
  expect(
    reviewBounds({ left: -1440, top: 100, width: 1440, height: 900 }),
  ).toEqual({ left: -990, top: 255, width: 540, height: 590 });
});
it('fits a smaller window and leaves unknown coordinates to Chrome', () => {
  expect(reviewBounds({ left: 20, top: 40, width: 480, height: 510 })).toEqual({
    left: 20,
    top: 40,
    width: 480,
    height: 510,
  });
  expect(reviewBounds({})).toEqual({ width: 540, height: 590 });
});

it('focuses reviews explicitly opened from extension controls', async () => {
  const create = vi.fn().mockResolvedValue({ tabs: [{ id: 4 }] });
  const update = vi.fn();
  const query = vi
    .fn()
    .mockResolvedValueOnce([])
    .mockResolvedValue([{ id: 4, windowId: 3, url: 'review.html' }]);
  vi.stubGlobal('chrome', {
    runtime: { getURL: () => 'review.html' },
    windows: {
      getLastFocused: vi.fn().mockResolvedValue({}),
      get: vi.fn().mockResolvedValue({ type: 'popup' }),
      create,
      update,
    },
    tabs: { query, update: vi.fn() },
  });
  try {
    await openAdapterReview();
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ focused: true }),
    );
    await openAdapterReview();
    expect(update).toHaveBeenCalledWith(
      3,
      expect.objectContaining({ focused: true }),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
