/* globals describe, it, expect, jest, beforeAll, afterAll */

jest.mock('./resolvers/itinerary', () => ({
  translateItineraryBooking: jest.fn(async ({ rootValue }) => rootValue),
}));

const {
  searchItineraries,
  resolveTravelDateWindow,
  resolvePurchaseDateWindow,
} = require('./itinerary-search');

const realSetImmediate = setImmediate;

/**
 * Freeze time so "today-based" default windows are deterministic.
 * TRAVEL_WINDOW_SPAN_YEARS = 2, so the full span is 24 months.
 *
 * Anchored to 2025-06-15:
 *   today - 24 months = 2023-06-15
 *   today + 24 months = 2027-06-15
 */
const FROZEN_NOW = new Date('2025-06-15T00:00:00.000Z');

beforeAll(() => {
  jest.useFakeTimers();
  jest.setSystemTime(FROZEN_NOW);
});

afterAll(() => {
  jest.useRealTimers();
});

describe('searchItineraries agentReferenceIds', () => {
  const token = {
    hostConnectAgentID: 'agent-id',
    hostConnectAgentPassword: 'agent-password',
    hostConnectEndpoint: 'https://example.test/hostconnect',
  };

  const runSearch = (payload, callTourplan) => searchItineraries({
    token,
    axios: jest.fn(),
    typeDefsAndQueries: {
      itineraryBookingTypeDefs: {},
      itineraryBookingQuery: '',
    },
    payload,
    callTourplan,
  });

  const listRequestsFrom = callTourplan => callTourplan.mock.calls
    .map(([request]) => request.model.ListBookingsRequest)
    .filter(Boolean);

  it('uses entered-date filters without silently restricting travel dates', async () => {
    const callTourplan = jest.fn(async () => ({
      ListBookingsReply: { BookingHeaders: { BookingHeader: [] } },
    }));
    await runSearch({ purchaseDateStart: '2026-02-01', purchaseDateEnd: '2026-02-02' }, callTourplan);
    expect(listRequestsFrom(callTourplan)).toEqual([{
      AgentID: 'agent-id', Password: 'agent-password',
      BookingEnteredDateFrom: '2026-02-01', BookingEnteredDateTo: '2026-02-02',
    }]);
    callTourplan.mockClear();
    await runSearch({ purchaseDateStart: '2026-02-01', purchaseDateEnd: '2026-02-02',
      travelDateStart: '2028-01-01', travelDateEnd: '2028-01-31' }, callTourplan);
    expect(listRequestsFrom(callTourplan)[0]).toMatchObject({
      BookingEnteredDateFrom: '2026-02-01', BookingEnteredDateTo: '2026-02-02',
      TravelDateFrom: '2028-01-01', TravelDateTo: '2028-01-31',
    });
  });

  it('propagates entered-date retrieval timeouts instead of reporting successful empty coverage', async () => {
    const timeout = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
    const callTourplan = jest.fn().mockRejectedValue(timeout);
    await expect(runSearch({ purchaseDateStart: '2026-02-01', purchaseDateEnd: '2026-02-02' }, callTourplan))
      .rejects.toMatchObject({ code: 'ETIMEDOUT' });
    expect(callTourplan).toHaveBeenCalledTimes(1);
  });

  it('fails entered-date retrieval if a booking detail cannot be fetched', async () => {
    const callTourplan = jest.fn(async ({ model }) => {
      if (model.ListBookingsRequest) return { ListBookingsReply: { BookingHeaders: { BookingHeader: [{ BookingId: 'A' }] } } };
      throw Object.assign(new Error('detail timeout'), { code: 'ETIMEDOUT' });
    });
    await expect(runSearch({ purchaseDateStart: '2026-02-01', purchaseDateEnd: '2026-02-02' }, callTourplan))
      .rejects.toMatchObject({ code: 'ETIMEDOUT' });
  });

  it('treats a numeric agentReferenceIds value as an exact AgentRef with explicit precedence', async () => {
    const callTourplan = jest.fn(async ({ model }) => {
      if (model.ListBookingsRequest) {
        return {
          ListBookingsReply: {
            BookingHeaders: { BookingHeader: [{ BookingId: '777' }] },
          },
        };
      }
      return { GetBookingReply: { BookingId: '777' } };
    });

    const result = await runSearch({
      agentReferenceIds: 501,
      bookingReferenceIds: ['IGNORE-REF'],
      bookingId: '501',
      name: 'Ignore name',
      travelDateStart: '2026-01-01',
      travelDateEnd: '2026-12-31',
      purchaseDateStart: '2026-02-01',
      purchaseDateEnd: '2026-03-01',
    }, callTourplan);

    const listRequests = listRequestsFrom(callTourplan);
    expect(listRequests).toEqual([{
      AgentID: 'agent-id',
      Password: 'agent-password',
      AgentRef: '501',
    }]);
    expect(listRequests).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ BookingId: '501' }),
    ]));
    expect(listRequests).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ Ref: '501' }),
    ]));
    expect(result.bookings).toEqual([{
      BookingId: '777',
      agentId: 'agent-id',
    }]);
  });

  it('normalizes a scalar string agentReferenceIds value', async () => {
    const callTourplan = jest.fn(async () => ({
      ListBookingsReply: { BookingHeaders: { BookingHeader: [] } },
    }));

    const result = await runSearch({ agentReferenceIds: ' REF-SCALAR ' }, callTourplan);

    expect(listRequestsFrom(callTourplan)).toEqual([{
      AgentID: 'agent-id',
      Password: 'agent-password',
      AgentRef: 'REF-SCALAR',
    }]);
    expect(result).toEqual({ bookings: [] });
  });

  it('tries the raw AgentRef before the provider-safe value after a miss', async () => {
    const rawAgentReference = 'X'.repeat(61);
    const callTourplan = jest.fn(async ({ model }) => {
      if (model.ListBookingsRequest) {
        return {
          ListBookingsReply: {
            BookingHeaders: {
              BookingHeader: model.ListBookingsRequest.AgentRef === 'X'.repeat(60)
                ? [{ BookingId: '778' }]
                : [],
            },
          },
        };
      }
      return { GetBookingReply: { BookingId: '778' } };
    });

    const result = await runSearch({ agentReferenceIds: [rawAgentReference] }, callTourplan);

    expect(listRequestsFrom(callTourplan).map(request => request.AgentRef)).toEqual([
      rawAgentReference,
      'X'.repeat(60),
    ]);
    expect(result.bookings.map(booking => booking.BookingId)).toEqual(['778']);
  });

  it('does not try the provider-safe AgentRef after the raw value matches', async () => {
    const rawAgentReference = 'Müller – external booking';
    const callTourplan = jest.fn(async ({ model }) => {
      if (model.ListBookingsRequest) {
        return {
          ListBookingsReply: {
            BookingHeaders: { BookingHeader: [{ BookingId: '779' }] },
          },
        };
      }
      return { GetBookingReply: { BookingId: '779' } };
    });

    const result = await runSearch({ agentReferenceIds: [rawAgentReference] }, callTourplan);

    expect(listRequestsFrom(callTourplan).map(request => request.AgentRef))
      .toEqual([rawAgentReference]);
    expect(result.bookings.map(booking => booking.BookingId)).toEqual(['779']);
  });

  it('normalizes array values and deduplicates AgentRef searches and booking results', async () => {
    const callTourplan = jest.fn(async ({ model }) => {
      const listRequest = model.ListBookingsRequest;
      if (listRequest && listRequest.AgentRef === 'REF-A') {
        return {
          ListBookingsReply: {
            BookingHeaders: {
              BookingHeader: [{ BookingId: '601' }, { BookingId: '602' }],
            },
          },
        };
      }
      if (listRequest && listRequest.AgentRef === '700') {
        return {
          ListBookingsReply: {
            BookingHeaders: { BookingHeader: [{ BookingId: '602' }] },
          },
        };
      }
      if (model.GetBookingRequest) {
        return {
          GetBookingReply: { BookingId: model.GetBookingRequest.BookingId },
        };
      }
      throw new Error(`Unexpected request: ${JSON.stringify(model)}`);
    });

    const result = await runSearch({
      agentReferenceIds: [' REF-A ', 700, 'REF-A', null, {}, true, Infinity],
    }, callTourplan);

    expect(listRequestsFrom(callTourplan)).toEqual([
      {
        AgentID: 'agent-id',
        Password: 'agent-password',
        AgentRef: 'REF-A',
      },
      {
        AgentID: 'agent-id',
        Password: 'agent-password',
        AgentRef: '700',
      },
    ]);
    expect(result.bookings.map(booking => booking.BookingId)).toEqual(['601', '602']);
    const getBookingIds = callTourplan.mock.calls
      .map(([request]) => request.model.GetBookingRequest)
      .filter(Boolean)
      .map(request => request.BookingId);
    expect(getBookingIds).toEqual(['601', '602']);
  });

  it('deduplicates provider-safe AgentRef variants across inputs', async () => {
    const rawAgentReference = 'A'.repeat(61);
    const callTourplan = jest.fn(async () => ({
      ListBookingsReply: { BookingHeaders: { BookingHeader: [] } },
    }));

    const result = await runSearch({
      agentReferenceIds: [rawAgentReference, 'A'.repeat(60)],
    }, callTourplan);

    expect(listRequestsFrom(callTourplan).map(request => request.AgentRef)).toEqual([
      rawAgentReference,
      'A'.repeat(60),
    ]);
    expect(result).toEqual({ bookings: [] });
  });

  it('keeps successful AgentRef results when another fan-out request fails', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const callTourplan = jest.fn(async ({ model }) => {
      const listRequest = model.ListBookingsRequest;
      if (listRequest && listRequest.AgentRef === 'FAIL') {
        throw new Error('Request failed with status code 500 for FAIL');
      }
      if (listRequest && listRequest.AgentRef === 'GOOD') {
        return {
          ListBookingsReply: {
            BookingHeaders: { BookingHeader: [{ BookingId: '801' }] },
          },
        };
      }
      return { GetBookingReply: { BookingId: model.GetBookingRequest.BookingId } };
    });

    try {
      const result = await runSearch({ agentReferenceIds: ['FAIL', 'GOOD'] }, callTourplan);

      expect(result.bookings.map(booking => booking.BookingId)).toEqual(['801']);
      expect(warnSpy).toHaveBeenCalledWith(
        '[tourplan] AgentRef ListBookingsRequest failed status=%s error=%s',
        'unknown',
        'Request failed with status code 500 for [redacted]',
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('FAIL');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('limits concurrent AgentRef ListBookings requests while attempting every reference', async () => {
    const agentReferenceIds = Array.from({ length: 20 }, (_, idx) => `REF-${idx}`);
    const pendingListRequests = [];
    let activeListRequests = 0;
    let maxActiveListRequests = 0;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const callTourplan = jest.fn(({ model }) => {
      if (model.GetBookingRequest) {
        return global.Promise.resolve({
          GetBookingReply: { BookingId: model.GetBookingRequest.BookingId },
        });
      }

      const { AgentRef } = model.ListBookingsRequest;
      activeListRequests += 1;
      maxActiveListRequests = Math.max(maxActiveListRequests, activeListRequests);
      return new global.Promise((resolve, reject) => {
        pendingListRequests.push({
          AgentRef,
          settle: () => {
            activeListRequests -= 1;
            if (AgentRef === 'REF-7') {
              reject(new Error('Request failed with status code 500: failed AgentRef'));
              return;
            }
            resolve({
              ListBookingsReply: {
                BookingHeaders: {
                  BookingHeader: AgentRef === 'REF-19' ? [{ BookingId: '901' }] : [],
                },
              },
            });
          },
        });
      });
    });

    try {
      const searchPromise = runSearch({ agentReferenceIds }, callTourplan);
      const flushAsyncWork = remainingTicks => (
        new global.Promise(resolve => realSetImmediate(resolve))
          .then(() => (remainingTicks > 1 ? flushAsyncWork(remainingTicks - 1) : undefined))
      );
      const settleStartedListRequests = async () => {
        if (listRequestsFrom(callTourplan).length >= agentReferenceIds.length) return;
        expect(activeListRequests).toBeLessThanOrEqual(10);
        expect(pendingListRequests.length).toBeGreaterThan(0);
        pendingListRequests.splice(0).forEach(({ settle }) => settle());
        await flushAsyncWork(4);
        await settleStartedListRequests();
      };
      await flushAsyncWork(4);
      await settleStartedListRequests();
      pendingListRequests.splice(0).forEach(({ settle }) => settle());
      await flushAsyncWork(4);

      const result = await searchPromise;

      expect(maxActiveListRequests).toBeLessThanOrEqual(10);
      expect(listRequestsFrom(callTourplan).map(request => request.AgentRef).sort())
        .toEqual([...agentReferenceIds].sort());
      expect(result.bookings.map(booking => booking.BookingId)).toEqual(['901']);
      expect(warnSpy).toHaveBeenCalledWith(
        '[tourplan] AgentRef ListBookingsRequest failed status=%s error=%s',
        'unknown',
        'Request failed with status code 500: failed AgentRef',
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('REF-7');
    } finally {
      pendingListRequests.splice(0).forEach(({ settle }) => settle());
      warnSpy.mockRestore();
    }
  });

  it('fails closed when more than 20 AgentRef values are provided', async () => {
    const callTourplan = jest.fn();
    const agentReferenceIds = Array.from({ length: 21 }, (_, idx) => `REF-${idx}`);

    const result = await runSearch({
      agentReferenceIds,
      bookingId: 'SHOULD-NOT-FALL-BACK',
    }, callTourplan);

    expect(result).toEqual({ bookings: [] });
    expect(callTourplan).not.toHaveBeenCalled();
  });

  it('counts duplicate AgentRef values toward the hard input limit', async () => {
    const callTourplan = jest.fn();

    const result = await runSearch({
      agentReferenceIds: Array(21).fill('REF-DUPLICATE'),
    }, callTourplan);

    expect(result).toEqual({ bookings: [] });
    expect(callTourplan).not.toHaveBeenCalled();
  });

  it('counts malformed entries toward the raw AgentRef input limit', async () => {
    const callTourplan = jest.fn();

    const result = await runSearch({
      agentReferenceIds: [
        ...Array.from({ length: 20 }, (_, idx) => `REF-${idx}`),
        null,
      ],
    }, callTourplan);

    expect(result).toEqual({ bookings: [] });
    expect(callTourplan).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty list', []],
    ['blank and absent entries', [' ', null, undefined]],
    ['values removed by XML sanitization', ['\u0001']],
    ['malformed entries', [{}, true, false, NaN, Infinity]],
    ['an explicit undefined scalar', undefined],
  ])('returns empty without a HostConnect request for %s', async (description, agentReferenceIds) => {
    const callTourplan = jest.fn();

    const result = await runSearch({
      agentReferenceIds,
      bookingId: 'SHOULD-NOT-FALL-BACK',
      bookingReferenceIds: ['SHOULD-NOT-FALL-BACK'],
      name: 'Should not fall back',
    }, callTourplan);

    expect(result).toEqual({ bookings: [] });
    expect(callTourplan).not.toHaveBeenCalled();
  });

  it('returns empty without a HostConnect request for a blank bookingId', async () => {
    const callTourplan = jest.fn();

    const result = await runSearch({ bookingId: '   ' }, callTourplan);

    expect(result).toEqual({ bookings: [] });
    expect(callTourplan).not.toHaveBeenCalled();
  });

  it.each([
    ['bookingReferenceIds', { bookingReferenceIds: ['LEGACY-REF'] }, 1],
    ['bookingId', { bookingId: '12345' }, 3],
    ['name', { name: 'Legacy Booking' }, 1],
    [
      'travel dates',
      { travelDateStart: '2026-01-01', travelDateEnd: '2026-01-31' },
      1,
    ],
  ])('keeps legacy %s application failures as empty results', async (
    description,
    payload,
    expectedRequests,
  ) => {
    const callTourplan = jest.fn(async () => {
      throw new Error('ListBookingsRequest failed: No matching bookings');
    });

    const result = await runSearch(payload, callTourplan);

    expect(result).toEqual({ bookings: [] });
    expect(callTourplan).toHaveBeenCalledTimes(expectedRequests);
  });

  it('uses raw and provider-safe AgentRef variants for a bookingId fallback', async () => {
    const rawBookingId = 'Z'.repeat(61);
    const callTourplan = jest.fn(async ({ model }) => {
      if (model.ListBookingsRequest) {
        const { AgentRef } = model.ListBookingsRequest;
        return {
          ListBookingsReply: {
            BookingHeaders: {
              BookingHeader: AgentRef === 'Z'.repeat(60) ? [{ BookingId: '880' }] : [],
            },
          },
        };
      }
      return { GetBookingReply: { BookingId: '880' } };
    });

    const result = await runSearch({ bookingId: rawBookingId }, callTourplan);

    expect(listRequestsFrom(callTourplan)
      .filter(request => Object.prototype.hasOwnProperty.call(request, 'AgentRef'))
      .map(request => request.AgentRef)).toEqual([rawBookingId, 'Z'.repeat(60)]);
    expect(result.bookings.map(booking => booking.BookingId)).toEqual(['880']);
  });
});

// ---------------------------------------------------------------------------
// resolveTravelDateWindow
// ---------------------------------------------------------------------------

describe('resolveTravelDateWindow', () => {
  describe('both dates provided', () => {
    it('returns the range unchanged when it fits within 24 months', () => {
      expect(resolveTravelDateWindow('2025-01-01', '2025-06-30'))
        .toEqual({ from: '2025-01-01', to: '2025-06-30' });
    });

    it('caps `to` at start + 24 months when the range exceeds 2 years', () => {
      expect(resolveTravelDateWindow('2024-01-01', '2030-12-31'))
        .toEqual({ from: '2024-01-01', to: '2026-01-01' });
    });

    it('normalises reversed dates (end before start)', () => {
      expect(resolveTravelDateWindow('2025-06-30', '2025-01-01'))
        .toEqual({ from: '2025-01-01', to: '2025-06-30' });
    });

    it('strips time components from both dates', () => {
      expect(resolveTravelDateWindow(
        '2025-01-01T10:00:00.000Z',
        '2025-06-30T23:59:59.997Z',
      )).toEqual({ from: '2025-01-01', to: '2025-06-30' });
    });

    it('handles equal start and end dates', () => {
      expect(resolveTravelDateWindow('2025-03-10', '2025-03-10'))
        .toEqual({ from: '2025-03-10', to: '2025-03-10' });
    });
  });

  describe('only start date provided', () => {
    it('sets `to` to start + 24 months', () => {
      expect(resolveTravelDateWindow('2025-01-01', null))
        .toEqual({ from: '2025-01-01', to: '2027-01-01' });
    });

    it('treats undefined end the same as null', () => {
      expect(resolveTravelDateWindow('2025-01-01', undefined))
        .toEqual({ from: '2025-01-01', to: '2027-01-01' });
    });

    it('strips time component from start', () => {
      expect(resolveTravelDateWindow('2025-01-01T08:30:00.000Z', null))
        .toEqual({ from: '2025-01-01', to: '2027-01-01' });
    });
  });

  describe('only end date provided', () => {
    it('sets `from` to end - 24 months', () => {
      expect(resolveTravelDateWindow(null, '2025-06-15'))
        .toEqual({ from: '2023-06-15', to: '2025-06-15' });
    });

    it('treats undefined start the same as null', () => {
      expect(resolveTravelDateWindow(undefined, '2025-06-15'))
        .toEqual({ from: '2023-06-15', to: '2025-06-15' });
    });
  });

  describe('no dates provided', () => {
    it('defaults to today - 24 months → today + 24 months', () => {
      expect(resolveTravelDateWindow(null, null))
        .toEqual({ from: '2023-06-15', to: '2027-06-15' });
    });

    it('treats undefined the same as null', () => {
      expect(resolveTravelDateWindow(undefined, undefined))
        .toEqual({ from: '2023-06-15', to: '2027-06-15' });
    });
  });
});

// ---------------------------------------------------------------------------
// resolvePurchaseDateWindow
// ---------------------------------------------------------------------------

describe('resolvePurchaseDateWindow', () => {
  describe('both dates provided', () => {
    it('returns the range unchanged when it fits within 24 months', () => {
      expect(resolvePurchaseDateWindow('2025-01-01', '2025-06-30'))
        .toEqual({ from: '2025-01-01', to: '2025-06-30' });
    });

    it('caps `to` at start + 24 months when the range exceeds 2 years', () => {
      expect(resolvePurchaseDateWindow('2023-01-01', '2030-12-31'))
        .toEqual({ from: '2023-01-01', to: '2025-01-01' });
    });

    it('normalises reversed dates (end before start)', () => {
      expect(resolvePurchaseDateWindow('2025-06-30', '2025-01-01'))
        .toEqual({ from: '2025-01-01', to: '2025-06-30' });
    });

    it('strips time components from both dates', () => {
      expect(resolvePurchaseDateWindow(
        '2025-01-01T10:00:00.000Z',
        '2025-06-30T23:59:59.997Z',
      )).toEqual({ from: '2025-01-01', to: '2025-06-30' });
    });

    it('handles equal start and end dates', () => {
      expect(resolvePurchaseDateWindow('2025-03-10', '2025-03-10'))
        .toEqual({ from: '2025-03-10', to: '2025-03-10' });
    });
  });

  describe('only start date provided', () => {
    it('sets `to` to start + 24 months', () => {
      expect(resolvePurchaseDateWindow('2025-01-01', null))
        .toEqual({ from: '2025-01-01', to: '2027-01-01' });
    });

    it('treats undefined end the same as null', () => {
      expect(resolvePurchaseDateWindow('2025-01-01', undefined))
        .toEqual({ from: '2025-01-01', to: '2027-01-01' });
    });
  });

  describe('only end date provided', () => {
    it('sets `from` to end - 24 months', () => {
      expect(resolvePurchaseDateWindow(null, '2025-06-15'))
        .toEqual({ from: '2023-06-15', to: '2025-06-15' });
    });

    it('treats undefined start the same as null', () => {
      expect(resolvePurchaseDateWindow(undefined, '2025-06-15'))
        .toEqual({ from: '2023-06-15', to: '2025-06-15' });
    });
  });

  describe('no dates provided', () => {
    it('defaults to today - 24 months → today (purchases are in the past)', () => {
      expect(resolvePurchaseDateWindow(null, null))
        .toEqual({ from: '2023-06-15', to: '2025-06-15' });
    });

    it('treats undefined the same as null', () => {
      expect(resolvePurchaseDateWindow(undefined, undefined))
        .toEqual({ from: '2023-06-15', to: '2025-06-15' });
    });
  });
});

describe('searchItineraries idsOnly', () => {
  const token = {
    hostConnectAgentID: 'agent-id',
    hostConnectAgentPassword: 'agent-password',
    hostConnectEndpoint: 'https://example.test/hostconnect',
  };

  const runSearch = (payload, callTourplan) => searchItineraries({
    token,
    axios: jest.fn(),
    typeDefsAndQueries: {
      itineraryBookingTypeDefs: {},
      itineraryBookingQuery: '',
    },
    payload,
    callTourplan,
  });

  const listReply = headers => ({
    ListBookingsReply: { BookingHeaders: { BookingHeader: headers } },
  });

  it('returns the Booking IDs of an entered-date window without a detail call', async () => {
    const callTourplan = jest.fn(async ({ model }) => {
      if (model.ListBookingsRequest) {
        return listReply([{ BookingId: '101' }, { BookingId: '102' }, { BookingId: '101' }]);
      }
      throw new Error('Unexpected detail request');
    });

    const result = await runSearch({
      idsOnly: true,
      purchaseDateStart: '2026-10-01',
      purchaseDateEnd: '2026-11-01',
    }, callTourplan);

    expect(callTourplan).toHaveBeenCalledTimes(1);
    expect(callTourplan.mock.calls[0][0].model).toEqual({
      ListBookingsRequest: {
        AgentID: 'agent-id',
        Password: 'agent-password',
        BookingEnteredDateFrom: '2026-10-01',
        BookingEnteredDateTo: '2026-11-01',
      },
    });
    expect(result).toEqual({
      bookings: [],
      bookingIds: ['101', '102'],
      appliedFilters: {
        BookingEnteredDateFrom: '2026-10-01',
        BookingEnteredDateTo: '2026-11-01',
      },
    });
  });

  it.each([
    ['entered dates only', {}],
    ['entered and travel dates', { travelDateStart: '2027-01-01', travelDateEnd: '2027-06-30' }],
  ])('sends the same ListBookingsRequest as a normal search (%s)', async (description, extraPayload) => {
    const payload = { purchaseDateStart: '2026-10-01', purchaseDateEnd: '2026-11-01', ...extraPayload };
    const listRequests = async searchPayload => {
      const callTourplan = jest.fn(async ({ model }) => {
        if (model.ListBookingsRequest) return listReply({ BookingId: '101' });
        return { GetBookingReply: { BookingId: '101' } };
      });
      await runSearch(searchPayload, callTourplan);
      return callTourplan.mock.calls
        .map(([request]) => request.model.ListBookingsRequest)
        .filter(Boolean);
    };

    const normalRequests = await listRequests(payload);
    const idsOnlyRequests = await listRequests({ ...payload, idsOnly: true });

    expect(idsOnlyRequests).toEqual(normalRequests);
  });

  it('reports the travel window it sent and reads a single header', async () => {
    const callTourplan = jest.fn(async () => listReply({ BookingId: '101' }));

    const result = await runSearch({
      idsOnly: true,
      purchaseDateStart: '2026-10-01',
      purchaseDateEnd: '2026-11-01',
      travelDateStart: '2027-01-01',
      travelDateEnd: '2027-06-30',
    }, callTourplan);

    expect(result).toEqual({
      bookings: [],
      bookingIds: ['101'],
      appliedFilters: {
        TravelDateFrom: '2027-01-01',
        TravelDateTo: '2027-06-30',
        BookingEnteredDateFrom: '2026-10-01',
        BookingEnteredDateTo: '2026-11-01',
      },
    });
  });

  it.each([
    ['no entered-date end', { purchaseDateEnd: undefined }],
    ['no entered-date start', { purchaseDateStart: undefined }],
    ['a blank entered-date start', { purchaseDateStart: '  ' }],
    ['an entered date that is not YYYY-MM-DD', { purchaseDateStart: 'October 2026' }],
    ['a travel date that is not YYYY-MM-DD', { travelDateEnd: 'soon' }],
    ['an entered date that is not a calendar date', { purchaseDateEnd: '2026-02-30' }],
    ['a travel date that is not a calendar date', { travelDateStart: '2026-13-45' }],
    ['an entered-date window longer than 24 months', { purchaseDateStart: '2024-10-01', purchaseDateEnd: '2026-10-02' }],
    ['a travel window longer than 24 months', { travelDateStart: '2026-01-01', travelDateEnd: '2028-01-02' }],
    ['agentIds', { agentIds: ['AGT1'] }],
    ['bookingId', { bookingId: '101' }],
    ['bookingReferenceIds', { bookingReferenceIds: ['ABCD123'] }],
    ['agentReferenceIds', { agentReferenceIds: ['REF-1'] }],
    ['an empty agentReferenceIds list', { agentReferenceIds: [] }],
    ['name', { name: 'Smith' }],
  ])('rejects a request with %s before it calls Tourplan', async (description, overrides) => {
    const callTourplan = jest.fn();

    await expect(runSearch({
      idsOnly: true,
      purchaseDateStart: '2026-10-01',
      purchaseDateEnd: '2026-11-01',
      ...overrides,
    }, callTourplan)).rejects.toThrow(/^idsOnly /);
    expect(callTourplan).not.toHaveBeenCalled();
  });

  it.each([
    ['the string "true"', 'true'],
    ['the number 1', 1],
  ])('rejects idsOnly set to %s before it calls Tourplan', async (description, idsOnly) => {
    const callTourplan = jest.fn();

    await expect(runSearch({
      idsOnly,
      purchaseDateStart: '2026-10-01',
      purchaseDateEnd: '2026-11-01',
    }, callTourplan)).rejects.toThrow(/^idsOnly /);
    expect(callTourplan).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', ''],
    ['blank', '  '],
  ])('treats %s travel dates as absent', async (description, travelDate) => {
    const callTourplan = jest.fn(async () => listReply([]));

    const result = await runSearch({
      idsOnly: true,
      purchaseDateStart: '2026-10-01',
      purchaseDateEnd: '2026-11-01',
      travelDateStart: travelDate,
      travelDateEnd: travelDate,
    }, callTourplan);

    expect(result.appliedFilters).toEqual({
      BookingEnteredDateFrom: '2026-10-01',
      BookingEnteredDateTo: '2026-11-01',
    });
  });

  it('accepts windows of exactly 24 months', async () => {
    const callTourplan = jest.fn(async () => listReply([]));

    const result = await runSearch({
      idsOnly: true,
      purchaseDateStart: '2024-10-01',
      purchaseDateEnd: '2026-10-01',
      travelDateStart: '2026-01-01',
      travelDateEnd: '2028-01-01',
      name: '  ',
    }, callTourplan);

    expect(result.appliedFilters).toEqual({
      TravelDateFrom: '2026-01-01',
      TravelDateTo: '2028-01-01',
      BookingEnteredDateFrom: '2024-10-01',
      BookingEnteredDateTo: '2026-10-01',
    });
  });

  it('throws when the list request fails, also with travel dates', async () => {
    const callTourplan = jest.fn().mockRejectedValue(new Error('Server overloaded'));

    await expect(runSearch({
      idsOnly: true,
      purchaseDateStart: '2026-10-01',
      purchaseDateEnd: '2026-11-01',
      travelDateStart: '2027-01-01',
      travelDateEnd: '2027-06-30',
    }, callTourplan)).rejects.toThrow('Server overloaded');
  });

  it('returns no IDs for an empty reply', async () => {
    const callTourplan = jest.fn(async () => ({ ListBookingsReply: '' }));

    const result = await runSearch({
      idsOnly: true,
      purchaseDateStart: '2026-10-01',
      purchaseDateEnd: '2026-11-01',
    }, callTourplan);

    expect(result.bookingIds).toEqual([]);
  });

  it.each([
    ['no reply', undefined],
    ['a reply without ListBookingsReply', { GetBookingReply: '' }],
  ])('throws for %s instead of counting zero', async (description, reply) => {
    const callTourplan = jest.fn(async () => reply);

    await expect(runSearch({
      idsOnly: true,
      purchaseDateStart: '2026-10-01',
      purchaseDateEnd: '2026-11-01',
    }, callTourplan)).rejects.toThrow(/^idsOnly /);
  });
});
