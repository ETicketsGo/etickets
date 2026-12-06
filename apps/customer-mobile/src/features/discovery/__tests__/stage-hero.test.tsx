import React from 'react';
import { render, screen } from '@testing-library/react-native';
import { stageHeroLayout } from '../stage-hero-layout';
import { StageHero } from '../event-card';
import type { EventSummary } from '../schema';

jest.mock('@/services/env', () => ({ env: { apiUrl: 'https://api.example.test/api' } }));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));

/**
 * The home page's first picture. It used to be stretched over a box taller than it was wide,
 * which enlarged a 16:9 banner 1.6x on a moto g31 and cut off half the poster.
 */
describe('stageHeroLayout', () => {
  it('draws the banner at its own 16:9 shape across the full width', () => {
    // moto g31: 411 x 914 points.
    const l = stageHeroLayout({ width: 411, height: 914, hasPicture: true });
    expect(l.pictureHeight).toBe(231);
    expect(l.minHeight).toBeUndefined();
    expect(l.overlap).toBe(0);
  });

  it('scales with the screen, never wider than it', () => {
    for (const width of [320, 360, 393, 411, 430, 600]) {
      const l = stageHeroLayout({ width, height: 900, hasPicture: true });
      expect(l.pictureHeight / width).toBeCloseTo(9 / 16, 2);
    }
  });

  it('lets the text ride up over the faded bottom on a short phone, so Book tickets stays in view', () => {
    const l = stageHeroLayout({ width: 360, height: 640, hasPicture: true });
    expect(l.overlap).toBe(Math.round(203 * 0.3));
    // The scrim is fully dark from above the first line of text, so the text never sits on
    // the light poster (the 360x640 screenshot showed exactly that before this was added).
    const darkFromPoints = l.scrim[1] * l.pictureHeight;
    expect(darkFromPoints).toBeLessThanOrEqual(l.pictureHeight - l.overlap);
    expect(l.scrim[0]).toBeLessThan(l.scrim[1]);
  });

  it('fades only the bottom edge when the text starts below the picture', () => {
    expect(stageHeroLayout({ width: 411, height: 914, hasPicture: true }).scrim).toEqual([0.82, 1]);
  });

  it('keeps the old dark stage when the event has no picture', () => {
    expect(stageHeroLayout({ width: 411, height: 914, hasPicture: false })).toEqual({
      pictureHeight: 0,
      overlap: 0,
      minHeight: 470,
      paddingTop: 112,
      scrim: [0.82, 1],
    });
    expect(stageHeroLayout({ width: 360, height: 600, hasPicture: false }).minHeight).toBe(372);
  });
});

const event = {
  id: 'ev_1',
  slug: 'crochet-social',
  title: 'Crochet Social',
  category: 'Workshop',
  currency: 'INR',
  fromPriceMinor: 24900,
  nextSessionAt: '2026-12-20T05:30:00.000Z',
  organizer: 'Stitch & Spills!',
  imagePath: '/public/events/ev_1/images/img_1',
  imageVariants: { banner: '/public/events/ev_1/images/img_1/banner?v=abc' },
  venue: { name: 'Anthara Cafe', city: 'Hyderabad', timezone: 'Asia/Kolkata' },
} as unknown as EventSummary;

describe('StageHero', () => {
  it('draws the banner in a 16:9 box rather than as a stretched background', async () => {
    await render(<StageHero event={event} />);
    expect(screen.getByTestId('stage-hero-picture')).toBeTruthy();
    expect(screen.getByTestId('event-picture')).toHaveStyle({ aspectRatio: 16 / 9 });
    expect(screen.getByTestId('event-picture-image').props.contentFit).toBe('cover');
    expect(screen.getByText('Crochet Social')).toBeTruthy();
    expect(screen.getByLabelText('Book tickets, Crochet Social')).toBeTruthy();
  });

  it('keeps the dark stage with no picture box when there is no picture', async () => {
    await render(<StageHero event={{ ...event, imagePath: null, imageVariants: null }} />);
    expect(screen.queryByTestId('stage-hero-picture')).toBeNull();
    expect(screen.getByTestId('stage-hero')).toHaveStyle({ minHeight: expect.any(Number) });
  });
});
