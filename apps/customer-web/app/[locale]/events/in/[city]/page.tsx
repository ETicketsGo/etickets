import { CityEventsPage, cityPageMetadata } from '../../_city/city-page';

/** Events in one city of this country (`/events/in/<city>`). The page: `_city/city-page.tsx`. */
type Props = { params: Promise<{ locale: string; city: string }> };

export const generateMetadata = (props: Props) => cityPageMetadata('in', props);

export default function Page(props: Props) {
  return <CityEventsPage code="in" params={props.params} />;
}
