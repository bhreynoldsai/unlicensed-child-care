import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  FAILED_MATCH,
  mapboxResultIsTrustworthy,
  matchAddress,
  relaxedMatchIsTrustworthy,
  type AddressInput,
} from '@/lib/districts'

/**
 * These guard the one failure mode that is invisible in production: a relaxed
 * geocode that returns a *different* address and gets believed. A supporter
 * filed under the wrong legislator looks exactly like one filed correctly.
 */

const submitted = (over: Partial<AddressInput> = {}): AddressInput => ({
  street: '1500 N Patterson St',
  city: 'Valdosta',
  state: 'GA',
  zip: '31698',
  ...over,
})

describe('relaxedMatchIsTrustworthy', () => {
  it('rejects the real-world case that motivated it', () => {
    // Observed: dropping the ZIP turned N Patterson/31698 into S Patterson/31601.
    // Those two happen to share districts; the guard exists because the response
    // never tells you whether a substitution changed the answer.
    expect(
      relaxedMatchIsTrustworthy(submitted(), '1500 S PATTERSON ST, VALDOSTA, GA, 31601'),
    ).toBe(false)
  })

  it('accepts a match that only differs by normalization', () => {
    expect(
      relaxedMatchIsTrustworthy(submitted(), '1500 N PATTERSON ST, VALDOSTA, GA, 31698'),
    ).toBe(true)
  })

  it('rejects a different ZIP even when the street is identical', () => {
    expect(
      relaxedMatchIsTrustworthy(submitted(), '1500 N PATTERSON ST, VALDOSTA, GA, 31601'),
    ).toBe(false)
  })

  it('rejects a different house number', () => {
    expect(
      relaxedMatchIsTrustworthy(submitted(), '1502 N PATTERSON ST, VALDOSTA, GA, 31698'),
    ).toBe(false)
  })

  it('rejects a flipped directional', () => {
    expect(
      relaxedMatchIsTrustworthy(
        submitted({ street: '206 Washington St SW', city: 'Atlanta', zip: '30334' }),
        '206 WASHINGTON ST NW, ATLANTA, GA, 30334',
      ),
    ).toBe(false)
  })

  it('treats a spelled-out directional as equal to its abbreviation', () => {
    expect(
      relaxedMatchIsTrustworthy(
        submitted({ street: '1500 North Patterson St' }),
        '1500 N PATTERSON ST, VALDOSTA, GA, 31698',
      ),
    ).toBe(true)
  })

  it('allows a directional the submitter omitted', () => {
    // Normalization commonly adds one. Only a contradiction is disqualifying.
    expect(
      relaxedMatchIsTrustworthy(
        submitted({ street: '206 Washington St', city: 'Atlanta', zip: '30334' }),
        '206 WASHINGTON ST SW, ATLANTA, GA, 30334',
      ),
    ).toBe(true)
  })

  it('accepts a ZIP+4 response against a 5-digit submission', () => {
    expect(
      relaxedMatchIsTrustworthy(submitted(), '1500 N PATTERSON ST, VALDOSTA, GA, 31698-1234'),
    ).toBe(true)
  })

  it('rejects a response with no parseable ZIP', () => {
    expect(relaxedMatchIsTrustworthy(submitted(), 'PATTERSON ST, VALDOSTA, GA')).toBe(false)
  })

  it('ignores a unit that the submitter supplied and the geocoder dropped', () => {
    expect(
      relaxedMatchIsTrustworthy(
        submitted({ street: '860 Peachtree St NE Apt 1502', city: 'Atlanta', zip: '30308' }),
        '860 PEACHTREE ST NE, ATLANTA, GA, 30308',
      ),
    ).toBe(true)
  })
})

describe('mapboxResultIsTrustworthy', () => {
  const exact = {
    address_number: 'matched',
    street: 'matched',
    postcode: 'matched',
    region: 'matched',
    confidence: 'exact',
  }

  it('accepts an exact match that agrees on ZIP and state', () => {
    expect(mapboxResultIsTrustworthy(submitted(), exact, '31698', 'GA')).toBe(true)
  })

  it('rejects a result in a different ZIP', () => {
    expect(mapboxResultIsTrustworthy(submitted(), exact, '31601', 'GA')).toBe(false)
  })

  it('rejects a result in a different state', () => {
    expect(mapboxResultIsTrustworthy(submitted(), exact, '31698', 'FL')).toBe(false)
  })

  it('rejects low confidence even when every component "matched"', () => {
    expect(
      mapboxResultIsTrustworthy(submitted(), { ...exact, confidence: 'low' }, '31698', 'GA'),
    ).toBe(false)
  })

  it('rejects an approximated house number — it can land across a district line', () => {
    expect(
      mapboxResultIsTrustworthy(
        submitted(),
        { ...exact, address_number: 'unmatched' },
        '31698',
        'GA',
      ),
    ).toBe(false)
  })

  it('rejects an unmatched street', () => {
    expect(
      mapboxResultIsTrustworthy(submitted(), { ...exact, street: 'unmatched' }, '31698', 'GA'),
    ).toBe(false)
  })

  it('rejects a response with no match_code at all', () => {
    expect(mapboxResultIsTrustworthy(submitted(), undefined, '31698', 'GA')).toBe(false)
  })

  it('tolerates a ZIP+4 in the response', () => {
    expect(mapboxResultIsTrustworthy(submitted(), exact, '31698-1234', 'GA')).toBe(true)
  })
})

describe('matchAddress', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // No unit designator, so stripUnit() is a no-op and the "unit stripped" rung
  // never fires — only the exact and one-line queries hit the network.
  const address: AddressInput = {
    street: '206 Washington St SW',
    city: 'Atlanta',
    state: 'GA',
    zip: '30334',
  }

  function censusOkResponse(matchedAddress: string) {
    return {
      ok: true,
      json: async () => ({
        result: {
          addressMatches: [
            {
              matchedAddress,
              coordinates: { x: -84.4, y: 33.75 },
              geographies: {
                '2024 State Legislative Districts - Lower': [{ SLDL: '058', BASENAME: '58' }],
                '2024 State Legislative Districts - Upper': [{ SLDU: '036', BASENAME: '36' }],
                '119th Congressional Districts': [{ CD119: '05', BASENAME: '5' }],
                Counties: [{ BASENAME: 'Fulton' }],
              },
            },
          ],
        },
      }),
    }
  }

  it('rescues a match via the one-line rung when the exact-match query itself errors, instead of reporting the address as unmatched', async () => {
    // Reproduces the bug: a transient Census failure (5xx, timeout) on the
    // first query used to abort the whole ladder and skip the rescue rungs
    // that exist for exactly this case.
    const fetchMock = vi.fn(async (url: string | URL) => {
      const href = url.toString()
      if (href.includes('/geographies/onelineaddress?')) {
        return censusOkResponse('206 WASHINGTON ST SW, ATLANTA, GA, 30334')
      }
      if (href.includes('/geographies/address?')) {
        throw new Error('Census returned 502')
      }
      throw new Error(`unexpected URL in test: ${href}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await matchAddress(address)

    expect(result.matchQuality).toBe('approximate')
    expect(result.stateHouse).toBe('58')
    expect(result.stateSenate).toBe('36')
  })

  it('falls back to FAILED_MATCH only once every rung has errored', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('network down')
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await matchAddress(address)

    expect(result).toEqual(FAILED_MATCH)
    expect(fetchMock).toHaveBeenCalledTimes(2) // exact, then one-line
  })
})
