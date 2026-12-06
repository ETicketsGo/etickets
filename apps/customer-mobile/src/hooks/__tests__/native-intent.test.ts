import { redirectSystemPath } from '../../../app/+native-intent';

/**
 * The router opens nothing for an incoming link; useDeepLinks opens it, once. When both acted,
 * an event or film link stacked its page twice and Back needed two presses.
 */
describe('+native-intent redirectSystemPath', () => {
  it.each([
    'etickets://event/jazz-night',
    'etickets://movie/the-long-monsoon',
    'https://www.eticketsgo.com/events/jazz-night',
    'https://www.eticketsgo.com/movies/the-long-monsoon',
    'etickets://booking/cmxax6n950005f5cmxnezk32w',
    'etickets://checkout/return?booking=cmxax6n950005f5cmxnezk32w',
    'etickets://tickets',
    'https://evil.example/booking/cmxax6n950005f5cmxnezk32w',
  ])('leaves %s to the deep-link handler', (path) => {
    expect(redirectSystemPath({ path, initial: true })).toBeNull();
    expect(redirectSystemPath({ path, initial: false })).toBeNull();
  });
});
