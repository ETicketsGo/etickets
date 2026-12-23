/**
 * Promotional artwork drawn in the browser (canvas): the wall poster, a square post and a story.
 * Nothing is uploaded; the organizer downloads a PNG.
 *
 * The three share the same ingredients - the event's picture (when it can be read), title, date
 * and venue, the tracked QR code (src=qr) and the ETicketsGo mark - so one drawing routine lays
 * them out for each size.
 */

export type ArtworkKind = 'poster' | 'square' | 'story';

export const ARTWORK_SIZES: Record<ArtworkKind, { width: number; height: number; label: string }> =
  {
    poster: { width: 1080, height: 1350, label: 'Poster' },
    square: { width: 1080, height: 1080, label: 'Square post (1080x1080)' },
    story: { width: 1080, height: 1920, label: 'Story (1080x1920)' },
  };

export interface ArtworkInput {
  title: string;
  /** The event page, shown as text under the QR code (no tracking parameter). */
  displayUrl: string;
  /** The QR code image, which already encodes the tracked (src=qr) link. */
  qrDataUrl: string;
  /** The date and the venue, in that order. */
  facts: string[];
  /** The event's picture, if there is one. Drawn when it loads; the artwork never fails without it. */
  imageUrl?: string | null;
}

function loadImage(src: string, crossOrigin = false): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (crossOrigin) img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image failed to load'));
    img.src = src;
  });
}

/** Wrap text into lines no wider than `maxWidth` (the font must already be set on `ctx`). */
export function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line);
      line = word;
    } else {
      line = test;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** The ETicketsGo mark: a small ticket glyph and the name. Drawn, not loaded, so it never fails. */
function drawMark(ctx: CanvasRenderingContext2D, x: number, y: number) {
  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.roundRect(x, y - 34, 52, 40, 8);
  ctx.fill();
  ctx.fillStyle = '#4f46e5';
  ctx.beginPath();
  ctx.arc(x, y - 14, 8, 0, Math.PI * 2);
  ctx.arc(x + 52, y - 14, 8, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 36px system-ui, sans-serif';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText('ETicketsGo', x + 72, y);
  ctx.restore();
}

function drawBackground(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  photo: HTMLImageElement | null,
) {
  const grad = ctx.createLinearGradient(0, 0, W, H);
  grad.addColorStop(0, '#4f46e5');
  grad.addColorStop(1, '#0f172a');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);
  if (!photo) return;
  // Cover-fit the picture, then a scrim so white text stays readable on any photo.
  const scale = Math.max(W / photo.width, H / photo.height);
  const w = photo.width * scale;
  const h = photo.height * scale;
  ctx.drawImage(photo, (W - w) / 2, (H - h) / 2, w, h);
  const scrim = ctx.createLinearGradient(0, 0, 0, H);
  scrim.addColorStop(0, 'rgba(15,23,42,0.55)');
  scrim.addColorStop(0.45, 'rgba(15,23,42,0.45)');
  scrim.addColorStop(1, 'rgba(15,23,42,0.92)');
  ctx.fillStyle = scrim;
  ctx.fillRect(0, 0, W, H);
}

async function loadPhoto(url: string | null | undefined): Promise<HTMLImageElement | null> {
  if (!url) return null;
  try {
    return await loadImage(url, true);
  } catch {
    return null; // blocked or missing: the gradient background stands in
  }
}

function drawQr(
  ctx: CanvasRenderingContext2D,
  qr: HTMLImageElement,
  x: number,
  y: number,
  size: number,
) {
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.roundRect(x - 24, y - 24, size + 48, size + 48, 20);
  ctx.fill();
  ctx.drawImage(qr, x, y, size, size);
}

/** The wall poster: unchanged layout (title, when and where, QR panel). */
export async function buildPoster(input: ArtworkInput): Promise<string> {
  const { width: W, height: H } = ARTWORK_SIZES.poster;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');

  drawBackground(ctx, W, H, await loadPhoto(input.imageUrl));
  ctx.fillStyle = '#c7d2fe';
  ctx.font = '600 34px system-ui, sans-serif';
  ctx.fillText("YOU'RE INVITED", 90, 150);

  ctx.fillStyle = '#ffffff';
  ctx.font = '700 78px system-ui, sans-serif';
  const lines = wrapLines(ctx, input.title, W - 180).slice(0, 4);
  let y = 300;
  for (const line of lines) {
    ctx.fillText(line, 90, y, W - 180);
    y += 96;
  }
  y -= 96;

  ctx.fillStyle = '#e0e7ff';
  ctx.font = '500 38px system-ui, sans-serif';
  let factY = y + 80;
  for (const fact of input.facts) {
    if (factY > 640) break;
    ctx.fillText(fact, 90, factY, W - 180);
    factY += 52;
  }

  const qr = await loadImage(input.qrDataUrl);
  const qrSize = 460;
  const qrX = (W - qrSize) / 2;
  const qrY = 720;
  drawQr(ctx, qr, qrX, qrY, qrSize);

  ctx.fillStyle = '#e0e7ff';
  ctx.font = '500 30px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('Scan to get your tickets', W / 2, qrY + qrSize + 90);
  ctx.fillText(input.displayUrl, W / 2, qrY + qrSize + 140, W - 120);
  ctx.textAlign = 'left';
  drawMark(ctx, W - 90 - 260, 152);
  return canvas.toDataURL('image/png');
}

/**
 * A square post (feeds) or a story (full-screen, top and bottom kept clear of the app's own
 * controls). Picture behind, mark on top, title and facts, QR panel with the link.
 */
export async function buildSocialArt(
  kind: 'square' | 'story',
  input: ArtworkInput,
): Promise<string> {
  const { width: W, height: H } = ARTWORK_SIZES[kind];
  const story = kind === 'story';
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');

  drawBackground(ctx, W, H, await loadPhoto(input.imageUrl));

  // Stories keep ~250px clear at the top and ~250px at the bottom for the app's own controls.
  const top = story ? 250 : 90;
  drawMark(ctx, 80, top);

  const titleSize = story ? 92 : 72;
  const lineH = Math.round(titleSize * 1.2);
  ctx.fillStyle = '#c7d2fe';
  ctx.font = '600 32px system-ui, sans-serif';
  const labelY = story ? 560 : 300;
  ctx.fillText("YOU'RE INVITED", 80, labelY);
  ctx.fillStyle = '#ffffff';
  ctx.font = `700 ${titleSize}px system-ui, sans-serif`;
  const lines = wrapLines(ctx, input.title, W - 160).slice(0, 3);
  let y = labelY + lineH;
  for (const line of lines) {
    ctx.fillText(line, 80, y, W - 160);
    y += lineH;
  }

  ctx.fillStyle = '#e0e7ff';
  ctx.font = `500 ${story ? 42 : 34}px system-ui, sans-serif`;
  let factY = y + (story ? 10 : 0);
  for (const fact of input.facts.slice(0, 2)) {
    ctx.fillText(fact, 80, factY, W - 160);
    factY += story ? 58 : 46;
  }

  const qr = await loadImage(input.qrDataUrl);
  ctx.textAlign = 'center';
  if (story) {
    const size = 360;
    const qrY = H - 300 - size - 70;
    drawQr(ctx, qr, (W - size) / 2, qrY, size);
    ctx.fillStyle = '#e0e7ff';
    ctx.font = '500 32px system-ui, sans-serif';
    ctx.fillText('Scan to get your tickets', W / 2, qrY + size + 76);
    ctx.fillText(input.displayUrl, W / 2, qrY + size + 118, W - 120);
  } else {
    const size = 260;
    const qrX = W - 80 - size - 24;
    const qrY = H - 90 - size - 24;
    drawQr(ctx, qr, qrX, qrY, size);
    ctx.textAlign = 'left';
    ctx.fillStyle = '#e0e7ff';
    ctx.font = '500 30px system-ui, sans-serif';
    ctx.fillText('Scan to get your tickets', 80, H - 150, qrX - 120);
    ctx.font = '500 24px system-ui, sans-serif';
    ctx.fillText(input.displayUrl, 80, H - 105, qrX - 120);
  }
  ctx.textAlign = 'left';
  return canvas.toDataURL('image/png');
}

export function downloadDataUrl(dataUrl: string, filename: string) {
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}
