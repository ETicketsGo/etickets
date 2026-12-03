import type { PublicMovie } from '@eticketsgo/web-kit';
import { runtimeValue } from '@eticketsgo/web-kit/runtime-config';
import { loadPublic } from '@/lib/public-api';

const BUILD_API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000/api';
/** The running environment's API base (runtime-config.ts), else this build's. */
export const apiBase = () => runtimeValue('API_URL', BUILD_API) ?? BUILD_API;

/**
 * The published film, as the public catalogue has it. Cached by Next for an hour and shared by
 * the layout (title, canonical, Movie markup) and the page (the hero), so it is one request.
 */
export const loadMovie = (slug: string) =>
  loadPublic<PublicMovie>(`${apiBase()}/public/movies/${encodeURIComponent(slug)}`);
