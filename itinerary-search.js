const R = require('ramda');
const Promise = require('bluebird');
const {
  escapeInvalidXmlChars,
  normalizeAgentReference,
  hostConnectXmlOptions,
} = require('./utils');
const { translateItineraryBooking } = require('./resolvers/itinerary');

/** Years to extend the travel window when start or end is missing. */
const TRAVEL_WINDOW_SPAN_YEARS = 2;
const LIST_BOOKINGS_CONCURRENCY = 10;
const MAX_AGENT_REFERENCE_IDS = 20;

const buildAgentReferenceSearchVariants = value => {
  const rawReference = value == null ? '' : String(value).trim();
  if (!rawReference) return [];
  const normalizedReference = normalizeAgentReference(rawReference);
  if (!normalizedReference) return [];
  return normalizedReference && normalizedReference !== rawReference
    ? [rawReference, normalizedReference]
    : [rawReference];
};

/**
 * Extract the date prefix from a string in the format YYYY-MM-DD.
 * @param {string} value - The string to extract the date prefix from.
 * @returns {string} The date prefix.
 */
const isoDatePrefix = value => {
  if (value == null) return null;
  const m = String(value).trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
};

/**
 * Convert a date to an ISO date string (YYYY-MM-DD).
 * @param {Date} date - The date to convert.
 * @returns {string} The ISO date string.
 */
const toIsoDate = date => date.toISOString().slice(0, 10);

/**
 * Shift an ISO calendar date (YYYY-MM-DD) by a number of months in UTC.
 * Prefer over setUTCFullYear(+/-N) for calendar-aware ranges and consistent behavior
 * across leap years and odd TRAVEL_WINDOW_SPAN_YEARS values (e.g. 3 years => 36 months).
 */
const shiftIsoDateByMonths = (isoDate, months) => {
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return null;
  parsed.setUTCMonth(parsed.getUTCMonth() + months);
  return toIsoDate(parsed);
};

/**
 * Normalize order (from <= to) and cap `to` so the range is at most maxSpanMonths from `from`.
 */
const clampIsoDateRangeToMaxSpanMonths = (isoFrom, isoTo, maxSpanMonths) => {
  const from = isoFrom <= isoTo ? isoFrom : isoTo;
  let to = isoFrom <= isoTo ? isoTo : isoFrom;
  const cappedTo = shiftIsoDateByMonths(from, maxSpanMonths);
  if (cappedTo && to > cappedTo) {
    to = cappedTo;
  }
  return { from, to };
};

/**
 * Resolving a bounded ISO date window from optional start/end values.
 *
 * The one-sided and both-present cases are identical for all date windows: only the
 * "no dates supplied" fallback differs between travel and purchase windows, expressed
 * via `defaultFromOffset` and `defaultToOffset` (month offsets from today).
 *
 * TourPlan NX FindBookings API fields expect date-only values (YYYY-MM-DD) and
 * rejects values with a time component (e.g. ...T23:59:59.997), so all inputs are
 * normalized to date-prefix strings before use.
 *
 * @param {string|null} start - Caller-supplied start date (may contain a time component).
 * @param {string|null} end   - Caller-supplied end date (may contain a time component).
 * @param {number} defaultFromOffset - Month offset from today used as `from` when no dates are supplied.
 * @param {number} defaultToOffset  - Month offset from today used as `to` when no dates are supplied.
 * @returns {{ from: string, to: string }}
 */
const buildDateWindow = (start, end, defaultFromOffset, defaultToOffset) => {
  const normalizedStart = isoDatePrefix(start);
  const normalizedEnd = isoDatePrefix(end);
  const windowSpanMonths = TRAVEL_WINDOW_SPAN_YEARS * 12;

  if (normalizedStart && normalizedEnd) {
    return clampIsoDateRangeToMaxSpanMonths(normalizedStart, normalizedEnd, windowSpanMonths);
  }
  if (normalizedStart) {
    return {
      from: normalizedStart,
      to: shiftIsoDateByMonths(normalizedStart, windowSpanMonths) || normalizedStart,
    };
  }
  if (normalizedEnd) {
    return {
      from: shiftIsoDateByMonths(normalizedEnd, -windowSpanMonths) || normalizedEnd,
      to: normalizedEnd,
    };
  }
  const today = toIsoDate(new Date());
  return {
    from: shiftIsoDateByMonths(today, defaultFromOffset) || today,
    to: shiftIsoDateByMonths(today, defaultToOffset) || today,
  };
};

/**
 * Resolve the travel date window, restricted to TRAVEL_WINDOW_SPAN_YEARS.
 * Default (no dates): today − TRAVEL_WINDOW_SPAN_YEARS to today + TRAVEL_WINDOW_SPAN_YEARS.
 * @param {string} travelDateStart
 * @param {string} travelDateEnd
 * @returns {{ from: string, to: string }}
 */
const resolveTravelDateWindow = (travelDateStart, travelDateEnd) => {
  const windowSpanMonths = TRAVEL_WINDOW_SPAN_YEARS * 12;
  return buildDateWindow(travelDateStart, travelDateEnd, -windowSpanMonths, windowSpanMonths);
};

/**
 * Resolve the purchase date window, restricted to TRAVEL_WINDOW_SPAN_YEARS.
 * Default (no dates): today − 1 year to today (purchases are always in the past).
 * @param {string} purchaseDateStart
 * @param {string} purchaseDateEnd
 * @returns {{ from: string, to: string }}
 */
const resolvePurchaseDateWindow = (purchaseDateStart, purchaseDateEnd) => {
  const maxSpanMonths = TRAVEL_WINDOW_SPAN_YEARS * 12;
  return buildDateWindow(purchaseDateStart, purchaseDateEnd, -maxSpanMonths, 0);
};

const fetchFullBookingByBookingId = async (
  fieldName,
  fieldValue,
  callTourplan,
  getPayload,
  hostConnectAgentID,
  itineraryBookingTypeDefs,
  itineraryBookingQuery,
  rejectErrors = false,
  bookingStatusMap,
) => {
  try {
    const getBookingPayload = getPayload('GetBookingRequest', {
      [fieldName]: escapeInvalidXmlChars(fieldValue),
      ReturnAccountInfo: 'Y',
      ReturnRoomConfigs: 'Y',
    });
    const bookingReply = await callTourplan(getBookingPayload);
    const booking = R.path(['GetBookingReply'], bookingReply);
    if (rejectErrors && !booking) throw new Error('GetBookingReply is missing');
    return await translateItineraryBooking({
      rootValue: booking && { ...booking, agentId: hostConnectAgentID },
      typeDefs: itineraryBookingTypeDefs,
      query: itineraryBookingQuery,
      bookingStatusMap,
    });
  } catch (err) {
    if (rejectErrors) throw err;
    const detail = err instanceof Error ? (err.stack || err.message) : String(err);
    // Log the failing identifier so the booking can be investigated without
    // crashing the whole search — the caller filters out nulls.
    console.error(`[tourplan] fetchFullBookingByBookingId failed for ${fieldName}=${fieldValue}`, detail);
    return null;
  }
};

// The classic search has no agent filter, so agentIds is rejected as well.
const IDS_ONLY_REJECTED_KEYS = ['agentIds', 'bookingId', 'bookingReferenceIds', 'agentReferenceIds', 'name'];

const hasSearchValue = value => {
  if (value == null) return false;
  if (Array.isArray(value)) return value.length > 0;
  return String(value).trim() !== '';
};

// A calendar date survives a round trip through Date (2026-02-30 does not).
const isCalendarDate = isoDate => Boolean(isoDate)
  && !Number.isNaN(new Date(isoDate).getTime())
  && toIsoDate(new Date(isoDate)) === isoDate;

const assertIdsOnlyWindow = (label, start, end) => {
  [start, end].forEach(value => {
    if (hasSearchValue(value) && !isCalendarDate(isoDatePrefix(value))) {
      throw new Error(`idsOnly ${label} dates must be YYYY-MM-DD`);
    }
  });
  const from = isoDatePrefix(start);
  const to = isoDatePrefix(end);
  if (!from || !to) return;
  const [earlier, later] = from <= to ? [from, to] : [to, from];
  if (later > shiftIsoDateByMonths(earlier, TRAVEL_WINDOW_SPAN_YEARS * 12)) {
    throw new Error(`idsOnly ${label} window must not be longer than ${TRAVEL_WINDOW_SPAN_YEARS * 12} months`);
  }
};

// Throws before any Tourplan call, so an idsOnly count never runs on a silently changed scope.
// A present agentReferenceIds key, even an empty list, makes the normal search a reference search.
const isIdsOnlyConflict = (payload, key) => (key === 'agentReferenceIds'
  ? Object.prototype.hasOwnProperty.call(payload, key)
  : hasSearchValue(payload[key]));

const assertIdsOnlyPayload = payload => {
  const conflictingKeys = IDS_ONLY_REJECTED_KEYS.filter(key => isIdsOnlyConflict(payload, key));
  if (conflictingKeys.length) {
    throw new Error(`idsOnly cannot be combined with ${conflictingKeys.join(', ')}`);
  }
  if (!hasSearchValue(payload.purchaseDateStart) || !hasSearchValue(payload.purchaseDateEnd)) {
    throw new Error('idsOnly requires purchaseDateStart and purchaseDateEnd');
  }
  assertIdsOnlyWindow('purchase', payload.purchaseDateStart, payload.purchaseDateEnd);
  assertIdsOnlyWindow('travel', payload.travelDateStart, payload.travelDateEnd);
};

const toHeaderList = reply => {
  if (!reply || !Object.prototype.hasOwnProperty.call(reply, 'ListBookingsReply')) {
    throw new Error('idsOnly ListBookingsRequest returned no ListBookingsReply');
  }
  const headers = R.path(['ListBookingsReply', 'BookingHeaders', 'BookingHeader'], reply);
  if (headers == null) return [];
  return Array.isArray(headers) ? headers : [headers];
};

/**
 * idsOnly: run only the ListBookingsRequest step of a normal search and return the
 * Booking IDs, without one GetBookingRequest per booking. Every list error throws,
 * so a failed window is never reported as zero bookings.
 */
const searchBookingIdsOnly = async ({ payload, callTourplan, getPayload }) => {
  assertIdsOnlyPayload(payload);
  const {
    purchaseDateStart, purchaseDateEnd, travelDateStart, travelDateEnd,
  } = payload;
  const travelDateWindow = (hasSearchValue(travelDateStart) || hasSearchValue(travelDateEnd))
    && resolveTravelDateWindow(travelDateStart, travelDateEnd);
  const purchaseDateWindow = resolvePurchaseDateWindow(purchaseDateStart, purchaseDateEnd);
  const appliedFilters = {
    ...(travelDateWindow && {
      TravelDateFrom: travelDateWindow.from,
      TravelDateTo: travelDateWindow.to,
    }),
    BookingEnteredDateFrom: purchaseDateWindow.from,
    BookingEnteredDateTo: purchaseDateWindow.to,
  };
  const reply = await callTourplan(getPayload('ListBookingsRequest', appliedFilters));
  const bookingIds = R.uniq(toHeaderList(reply)
    .map(header => R.prop('BookingId', header))
    .filter(id => id != null && String(id).trim() !== '')
    .map(String));
  console.debug('[tourplan] idsOnly Booking IDs found: ', bookingIds.length);
  return { bookings: [], bookingIds, appliedFilters };
};

const searchItineraries = async ({
  token: {
    hostConnectAgentID,
    hostConnectAgentPassword,
    hostConnectEndpoint,
    bookingStatusMap,
  },
  axios,
  typeDefsAndQueries: {
    itineraryBookingTypeDefs,
    itineraryBookingQuery,
  },
  payload,
  callTourplan,
}) => {
  const {
    purchaseDateStart,
    purchaseDateEnd,
    travelDateStart,
    travelDateEnd,
    bookingReferenceIds,
    bookingId,
    name,
    agentReferenceIds,
  } = payload;
  const getPayload = (RequestType, RequestInput) => ({
    model: {
      [RequestType]: {
        AgentID: hostConnectAgentID,
        Password: hostConnectAgentPassword,
        ...RequestInput,
      },
    },
    endpoint: hostConnectEndpoint,
    axios,
    xmlOptions: hostConnectXmlOptions,
  });
  if (payload.idsOnly != null && typeof payload.idsOnly !== 'boolean') {
    throw new Error('idsOnly must be true or false');
  }
  if (payload.idsOnly === true) {
    return searchBookingIdsOnly({ payload, callTourplan, getPayload });
  }

  let searchCriteriaGroups = [];
  let applyBaseSearchFilters = false;
  let baseSearchFilters = null;

  // Step1: Build search criterias based on the provided search criteria.
  const hasAgentReferenceIds = Object.prototype.hasOwnProperty.call(payload, 'agentReferenceIds');
  const rawAgentReferenceIds = (
    Array.isArray(agentReferenceIds) ? agentReferenceIds : [agentReferenceIds]
  );
  if (hasAgentReferenceIds && rawAgentReferenceIds.length > MAX_AGENT_REFERENCE_IDS) {
    return { bookings: [] };
  }
  const agentReferenceSearchVariants = R.uniqBy(variants => variants[0], rawAgentReferenceIds
    .filter(ref => typeof ref === 'string' || (typeof ref === 'number' && Number.isFinite(ref)))
    .map(buildAgentReferenceSearchVariants)
    .filter(variants => variants.length > 0));
  if (hasAgentReferenceIds && !agentReferenceSearchVariants.length) {
    return { bookings: [] };
  }
  const normalizedBookingReferenceIds = (
    Array.isArray(bookingReferenceIds) ? bookingReferenceIds : [bookingReferenceIds]
  ).filter(v => v != null).map(v => escapeInvalidXmlChars(String(v).trim())).filter(Boolean);

  if (agentReferenceSearchVariants.length) {
    searchCriteriaGroups = agentReferenceSearchVariants
      .map(variants => variants.map(ref => ({ AgentRef: ref })));
  } else if (normalizedBookingReferenceIds.length) {
    // if bookingReferenceIds are provided other search criteria are ignored
    searchCriteriaGroups = R.uniq(normalizedBookingReferenceIds).map(ref => [{ Ref: ref }]);
  } else if (bookingId) {
    // if bookingId is provided other search criteria are ignored
    // and we search for bookings by bookingId, ref & agentRef
    const bookingIdText = String(bookingId).trim();
    const normalizedBookingId = escapeInvalidXmlChars(bookingIdText);
    if (!normalizedBookingId) return { bookings: [] };
    searchCriteriaGroups = [
      [{ BookingId: normalizedBookingId }],
      [{ Ref: normalizedBookingId }],
      buildAgentReferenceSearchVariants(bookingIdText).map(ref => ({ AgentRef: ref })),
    ];
  } else {
    applyBaseSearchFilters = true;
    if (name) {
      searchCriteriaGroups.push([{ NameContains: escapeInvalidXmlChars(name) }]);
    }
  }

  // Step3: Build base search filters.
  if (applyBaseSearchFilters) {
    baseSearchFilters = {};
    // Build base search filters.
    // If booking reference(s) or bookingid are provided these those are used.
    // But if no booking reference(s) or bookingid are provided then we use the travel
    // dates window as a base search filters. To keep the search bounded (and not crash Tourplan)
    // If purchase dates are provided then its part of base search filters.
    if (!(purchaseDateStart && purchaseDateEnd) || travelDateStart || travelDateEnd) {
      const travelDateWindow = resolveTravelDateWindow(travelDateStart, travelDateEnd);
      baseSearchFilters = {
        TravelDateFrom: travelDateWindow.from,
        TravelDateTo: travelDateWindow.to,
      };
    }
    if (purchaseDateStart || purchaseDateEnd) {
      const purchaseDateWindow = resolvePurchaseDateWindow(purchaseDateStart, purchaseDateEnd);
      baseSearchFilters.BookingEnteredDateFrom = purchaseDateWindow.from;
      baseSearchFilters.BookingEnteredDateTo = purchaseDateWindow.to;
    }
  }

  // Step4: Fetch for bookings based on the search criterias.
  const enteredDateOnly = Boolean(applyBaseSearchFilters && purchaseDateStart && purchaseDateEnd
    && !travelDateStart && !travelDateEnd);
  const allSearches = searchCriteriaGroups.length
    ? searchCriteriaGroups
    : [[baseSearchFilters]];
  const listSearchPromises = new Map();
  const settledSearches = await Promise.map(
    allSearches,
    async keyObjs => {
      const searchState = await Promise.reduce(keyObjs, async (state, keyObj) => {
        if (state.match) return state;
        try {
          let reply;
          try {
            const requestInput = {
              ...(baseSearchFilters ? { ...baseSearchFilters } : {}),
              ...keyObj,
            };
            const requestKey = JSON.stringify(requestInput);
            if (!listSearchPromises.has(requestKey)) {
              listSearchPromises.set(
                requestKey,
                callTourplan(getPayload('ListBookingsRequest', requestInput)),
              );
            }
            reply = await listSearchPromises.get(requestKey);
          /*
            <Reply>
              <ListBookingsReply>
                <BookingHeaders>
                  <BookingHeader>
                    <BookingId>320984</BookingId>
                    <Ref>ALFI399113</Ref>
                    <Name>Barbara Solomon x2 2554776</Name>
                    <NameAlias/>
                    <QB>B</QB>
                    <Consult>TEST AGENT OWNER</Consult>
                    <AgentRef>2554776</AgentRef>
                    <TravelDate>2025-04-06</TravelDate>
                    <EnteredDate>2025-01-30</EnteredDate>
                    <BookingStatus>Quotation iCom CNX</BookingStatus>
                    <BookingType>F</BookingType>
                    <IsInternetBooking>Y</IsInternetBooking>
                    <Currency>GBP</Currency>
                    <TotalPrice>1016738</TotalPrice>
                  </BookingHeader>
                </BookingHeaders>
              </ListBookingsReply>
            </Reply>
          */
          } catch (err) {
            const errMsg = typeof err === 'string' ? err : (err && err.message) || String(err);
            if (hasAgentReferenceIds || enteredDateOnly) {
              throw err instanceof Error ? err : Error(errMsg);
            }
            if (errMsg.includes('Request failed with status code')) throw Error(errMsg);
            // if it's not server error, we just considered as no booking is found
            reply = { ListBookingsReply: { BookingHeaders: { BookingHeader: [] } } };
          }
          const result = { status: 'fulfilled', value: reply };
          const bookingHeaders = R.pathOr(
            [],
            ['ListBookingsReply', 'BookingHeaders', 'BookingHeader'],
            reply,
          );
          if ((Array.isArray(bookingHeaders) && bookingHeaders.length) ||
            (!Array.isArray(bookingHeaders) && bookingHeaders)) {
            return { ...state, match: result };
          }
          return { ...state, emptyResult: result };
        } catch (reason) {
          const result = { status: 'rejected', reason };
          if (Object.prototype.hasOwnProperty.call(keyObj, 'AgentRef')) {
            const status = R.path(['response', 'status'], reason)
              || R.path(['status'], reason)
              || R.path(['code'], reason)
              || 'unknown';
            const agentReference = String(keyObj.AgentRef || '');
            const errorMessage = reason instanceof Error ? reason.message : String(reason);
            const redactedErrorMessage = agentReference
              ? errorMessage.split(agentReference).join('[redacted]')
              : errorMessage;
            console.warn(
              '[tourplan] AgentRef ListBookingsRequest failed status=%s error=%s',
              status,
              redactedErrorMessage,
            );
          }
          return state.firstRejection ? state : { ...state, firstRejection: result };
        }
      }, { match: null, emptyResult: null, firstRejection: null });
      return searchState.match || searchState.emptyResult || searchState.firstRejection;
    },
    { concurrency: LIST_BOOKINGS_CONCURRENCY },
  );

  // Step5: Get full booking details for each booking.
  const replyObjs = [];
  const rejectedSearches = [];

  settledSearches.forEach((result, idx) => {
    if (result.status === 'fulfilled') {
      replyObjs.push(result.value);
      return;
    }
    const keyObj = allSearches[idx][0];
    const { reason } = result;
    const errMsg = reason instanceof Error ? reason.message : String(reason);
    rejectedSearches.push(reason);
    if (!Object.prototype.hasOwnProperty.call(keyObj, 'AgentRef')) {
      console.warn('[tourplan] ListBookingsRequest failed', keyObj, errMsg);
    }
  });

  if (!replyObjs.length && rejectedSearches.length) {
    throw rejectedSearches[0];
  }
  const bookingHeadersRaw = R.flatten(
    replyObjs.map(o => R.pathOr(
      [],
      ['ListBookingsReply', 'BookingHeaders', 'BookingHeader'],
      o,
    )),
  );
  const bookingHeaders = R.uniqBy(
    R.prop('BookingId'),
    bookingHeadersRaw.filter(h => {
      const id = R.prop('BookingId', h);
      return id != null && String(id).trim() !== '';
    }),
  );
  const bookings = await Promise.map(
    bookingHeaders,
    header => fetchFullBookingByBookingId(
      'BookingId',
      R.prop('BookingId', header),
      callTourplan,
      getPayload,
      hostConnectAgentID,
      itineraryBookingTypeDefs,
      itineraryBookingQuery,
      enteredDateOnly,
      bookingStatusMap,
    ),
    { concurrency: 10 },
  );

  // Step6: Return the bookings.
  console.debug('[tourplan] Bookings Found: ', bookings ? bookings.length : 0);
  return {
    bookings: bookings ? bookings.filter(b => b) : [],
  };
};

module.exports = {
  searchItineraries,
  // Exported for unit testing and potential reuse elsewhere.
  resolveTravelDateWindow,
  resolvePurchaseDateWindow,
};
