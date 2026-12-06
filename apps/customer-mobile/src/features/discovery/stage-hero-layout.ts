import { EVENT_IMAGE_ASPECT } from '@/features/events/event-image';

/**
 * How the home page's stage hero is laid out on a screen of this size.
 *
 * ── WHY THE PICTURE IS NO LONGER THE BACKGROUND ──────────────────────────────────────
 * The hero used to stretch the event's 16:9 banner over a box about 470 points tall. On a
 * 411-point-wide phone that is a box taller than it is wide, so `cover` enlarged the banner
 * 1.6x and threw away half its width: an organizer's "CROCHET WORKSHOP" poster showed as
 * "CRO WORK". Now the banner is drawn at its own shape across the full width, and the text
 * sits on the stage below it.
 *
 * ── WHY THE TEXT STILL OVERLAPS ON A SHORT PHONE ─────────────────────────────────────
 * Everywhere else the text starts below the picture, so it never covers the poster's own
 * small print. The hero must keep "Book tickets" on the first screen: on a phone shorter than 700 points
 * the text rides up over the bottom of the picture, where the scrim has already faded it
 * into the stage, instead of pushing the button below the fold.
 */
export interface StageHeroLayout {
  /** Height of the picture box: the full width at the banner's shape. */
  pictureHeight: number;
  /** How far the text rides up over the bottom of the picture. */
  overlap: number;
  /** A floor on the hero's height, only when there is no picture to give it one. */
  minHeight: number | undefined;
  /** Space above the text when there is no picture (the old hero's pt-28). */
  paddingTop: number;
  /**
   * Where the scrim over the picture starts to darken and where it is fully the stage, as
   * fractions of the picture's height. Text is only ever laid over the fully dark part.
   */
  scrim: [number, number];
}

const SHORT_SCREEN = 700;

export function stageHeroLayout({
  width,
  height,
  hasPicture,
}: {
  width: number;
  height: number;
  hasPicture: boolean;
}): StageHeroLayout {
  const pictureHeight = Math.round(width / EVENT_IMAGE_ASPECT.banner);
  if (!hasPicture) {
    return {
      pictureHeight: 0,
      overlap: 0,
      // 470 on an ordinary phone, less on a small one, so "Book tickets" is on the first screen.
      minHeight: Math.min(470, height * 0.62),
      paddingTop: 112,
      scrim: [0.82, 1],
    };
  }
  const overlap = height < SHORT_SCREEN ? Math.round(pictureHeight * 0.3) : 0;
  // Fully dark from just above where the text begins, so no line sits on the poster itself.
  const dark = pictureHeight > 0 ? 1 - (overlap + 8) / pictureHeight : 1;
  return {
    pictureHeight,
    overlap,
    minHeight: undefined,
    paddingTop: 0,
    scrim: overlap > 0 ? [Math.max(0, dark - 0.25), dark] : [0.82, 1],
  };
}
