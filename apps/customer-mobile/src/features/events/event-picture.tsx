import { useState, type ReactNode } from 'react';
import { View } from 'react-native';
import { Image, type ImageLoadEventData } from 'expo-image';
import { env } from '@/services/env';
import {
  EVENT_IMAGE_ASPECT,
  eventImageUrl,
  type EventImageSource,
  type EventImageUse,
} from './event-image';

/** Fade-in on load, as the movie posters do: a spinner on a fast image is a flash of noise. */
const IMAGE_TRANSITION = 180;

/**
 * How far a loaded picture's shape may stray from its box before it is letterboxed rather
 * than cropped: 6%, so a 1376x768 original (1.79) in a 16:9 box (1.78) is still cropped, and
 * a portrait poster (0.67) uploaded before the copies were cut is shown whole.
 */
const LETTERBOX_TOLERANCE = 0.06;

/** Whether a picture of this shape would lose a noticeable part of itself to `cover`. */
export function needsLetterbox(pictureAspect: number | null, boxAspect: number): boolean {
  if (pictureAspect === null || !Number.isFinite(pictureAspect) || pictureAspect <= 0) {
    return false;
  }
  return Math.abs(pictureAspect - boxAspect) / boxAspect > LETTERBOX_TOLERANCE;
}

/**
 * An event's picture in a box of the shape its copy was cut to, or `fallback` when there is
 * no picture or it cannot be loaded.
 *
 * The box keeps its shape either way, so a shelf where some events have a picture and some do
 * not still lines up, and a picture arriving late does not push the text below it down.
 *
 * `letterbox`: when the picture that arrives is not the box's shape (an original from before
 * the API cut fixed-shape copies, often a portrait poster), show all of it over a blurred copy
 * of itself instead of cropping it to the box. A copy cut to the box's shape is drawn as before.
 */
export function EventPicture({
  event,
  use,
  fallback,
  className,
  letterbox = false,
}: {
  event: EventImageSource;
  use: EventImageUse;
  /** What the box shows without a picture. Null leaves it out entirely. */
  fallback: ReactNode | null;
  className?: string;
  letterbox?: boolean;
}) {
  const url = eventImageUrl(event, use, env.apiUrl);
  // A failed load (a deleted upload, no network) shows the fallback, not a blank box.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  // The shape of the picture that loaded, kept with its URL so a new picture starts afresh.
  const [loaded, setLoaded] = useState<{ url: string; aspect: number } | null>(null);
  const show = url !== null && url !== failedUrl;
  const boxAspect = EVENT_IMAGE_ASPECT[use];
  const fitWhole =
    letterbox && show && loaded?.url === url && needsLetterbox(loaded.aspect, boxAspect);

  const onLoad = letterbox
    ? (e: ImageLoadEventData) => {
        const { width, height } = e.source ?? {};
        if (url && width && height) setLoaded({ url, aspect: width / height });
      }
    : undefined;

  if (!show && fallback === null) return null;
  return (
    <View
      style={{ aspectRatio: boxAspect }}
      className={`overflow-hidden bg-background-subtle ${className ?? ''}`}
      testID={show ? 'event-picture' : 'event-picture-fallback'}
    >
      {show ? (
        <>
          {fitWhole ? (
            <Image
              source={{ uri: url }}
              style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}
              contentFit="cover"
              // Applied once when the bitmap is decoded, not per frame.
              blurRadius={24}
              accessible={false}
              cachePolicy="memory-disk"
              testID="event-picture-backdrop"
            />
          ) : null}
          <Image
            source={{ uri: url }}
            style={{ width: '100%', height: '100%' }}
            contentFit={fitWhole ? 'contain' : 'cover'}
            transition={IMAGE_TRANSITION}
            // Whatever contains the picture already announces the event; a duplicate alt reads twice.
            accessible={false}
            // The URL carries a version that changes when the picture or its crop does.
            cachePolicy="memory-disk"
            onLoad={onLoad}
            onError={() => setFailedUrl(url)}
            testID="event-picture-image"
          />
        </>
      ) : (
        <View className="flex-1 items-center justify-center">{fallback}</View>
      )}
    </View>
  );
}
