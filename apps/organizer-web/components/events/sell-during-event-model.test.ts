import { describe, expect, it } from 'vitest';
import {
  sellDuringEventBody,
  sellDuringEventFormFrom,
  stopMinutesError,
} from './sell-during-event-model';

describe('sell during the event', () => {
  it('is off for an event that never set it', () => {
    expect(sellDuringEventFormFrom({})).toEqual({ sellDuringEvent: false, stopMinutes: '0' });
  });

  it('sends the minutes when on, and 0 when off', () => {
    expect(sellDuringEventBody({ sellDuringEvent: true, stopMinutes: '30' })).toEqual({
      sellDuringEvent: true,
      sellDuringEventStopMinutes: 30,
    });
    expect(sellDuringEventBody({ sellDuringEvent: true, stopMinutes: '' })).toEqual({
      sellDuringEvent: true,
      sellDuringEventStopMinutes: 0,
    });
    expect(sellDuringEventBody({ sellDuringEvent: false, stopMinutes: '30' })).toEqual({
      sellDuringEvent: false,
      sellDuringEventStopMinutes: 0,
    });
  });

  it('refuses minutes that are not a whole number from 0 to 1440', () => {
    expect(stopMinutesError({ sellDuringEvent: true, stopMinutes: '15' })).toBeNull();
    expect(stopMinutesError({ sellDuringEvent: true, stopMinutes: '1440' })).toBeNull();
    expect(stopMinutesError({ sellDuringEvent: true, stopMinutes: '1441' })).toMatch(/1440/);
    expect(stopMinutesError({ sellDuringEvent: true, stopMinutes: '-5' })).toMatch(/whole/);
    expect(stopMinutesError({ sellDuringEvent: true, stopMinutes: '2.5' })).toMatch(/whole/);
    // Off: the field is not shown, so nothing in it is a problem.
    expect(stopMinutesError({ sellDuringEvent: false, stopMinutes: 'x' })).toBeNull();
  });
});
