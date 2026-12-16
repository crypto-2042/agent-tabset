import { expect, it } from 'vitest';
import { reviewBounds } from './review-window.js';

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
