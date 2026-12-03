import type { Metadata } from 'next';

/*
  No canonical by default under /events/in. A city page names its own (`[country]/[city]`);
  anything else here is a 404, and a 404 must not inherit "/events" as its canonical from the
  section layout above.
*/
export const metadata: Metadata = { alternates: {} };

export default function CityPagesLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
