/**
 * Solr logic contract tests.
 *
 * Each test pins one rule or case from docs/solr-contract.md, and its name
 * starts with that ID. If a change makes one of these fail, either the change
 * is unintended, or the contract is changing: update docs/solr-contract.md
 * and the test together, in the same commit.
 *
 * The tests start from a page URL (as the browser has it), run the real
 * parsing and query code, and record the exact Solr requests made. Solr
 * responses are canned, so the tests never touch the network.
 */
import fetch from 'cross-fetch'

import { parseCollectionsQuery } from '../parseCollectionsQuery'
import { queryFacetedCollections } from '../queryFacetedCollections'
import { Params } from '../../../types/global'

vi.mock('cross-fetch', () => ({ default: vi.fn() }))

const mockedFetch = fetch as unknown as ReturnType<typeof vi.fn>

const SOLR = 'https://pds.nasa.gov/services/search/search'

const MOON = 'urn:nasa:pds:context:target:satellite.earth.moon'
const MARS = 'urn:nasa:pds:context:target:planet.mars'
const VENUS = 'urn:nasa:pds:context:target:planet.venus'
const LRO_HOST = 'urn:nasa:pds:context:instrument_host:spacecraft.lro'
const LRO = 'urn:nasa:pds:context:investigation:mission.lunar_reconnaissance_orbiter'
const MRO = 'urn:nasa:pds:context:investigation:mission.mars_reconnaissance_orbiter'
const LOLA = 'urn:nasa:pds:context:instrument:lro.lola'

// Reference data: the only source of display names
const REFERENCE: Record<string, [string, string][]> = {
  Target: [[MOON, 'Moon'], [MARS, 'Mars'], [VENUS, 'Venus']],
  Investigation: [[LRO, 'Lunar Reconnaissance Orbiter'], [MRO, 'Mars Reconnaissance Orbiter']],
  Instrument: [[LOLA, 'Lunar Orbiter Laser Altimeter']]
}

interface FacetOption {
  title: string
  count: string
  applied: boolean
  links: { apply?: string, remove?: string }
}

interface FacetGroup {
  title: string
  children: FacetOption[]
}

type FacetFields =Partial<Record<'page_type' | 'investigation_ref' | 'instrument_ref' | 'target_ref', (string | number)[]>>

const solrResponse = (body: object) => ({
  status: 200,
  json: async () => body,
  clone() {
    return this
  }
})

const referenceResponse = (dataClass: string) => solrResponse({
  responseHeader: {},
  response: {
    numFound: REFERENCE[dataClass].length,
    start: 0,
    docs: REFERENCE[dataClass].map(([identifier, title]) => ({
      identifier: [identifier, `${identifier}::1.0`],
      title
    }))
  }
})

/**
 * Loads a page URL the way DataCatalog does: parse the query string, run the
 * query, and return the Solr requests made plus the facet lists shown.
 */
const loadPage = async (url: string, facetFields: FacetFields = {}) => {
  const requests: string[] = []

  mockedFetch.mockImplementation(async (requestUrl: string) => {
    requests.push(requestUrl)

    const dataClass = /q=data_class:(\w+)/.exec(requestUrl)?.[1]
    if (dataClass) return referenceResponse(dataClass)

    if (requestUrl.includes('facet=on')) {
      return solrResponse({
        responseHeader: {},
        response: {
          numFound: 0,
          start: 0,
          docs: []
        },
        facet_counts: { facet_fields: facetFields }
      })
    }

    return solrResponse({
      responseHeader: {},
      response: {
        numFound: 0,
        start: 0,
        docs: []
      }
    })
  })

  const params = parseCollectionsQuery(url) as Params
  const result = await queryFacetedCollections(params)

  // QueryResult types facets as [], but the code returns the group tree
  const groups = (result.facetData as unknown as {
    feed: { facets: { children: FacetGroup[] } }
  }).feed.facets.children
  const facet = (title: string) => groups.find((group) => group.title === title)!.children

  return {
    params,
    requests,
    facet
  }
}

// Splits a request URL into its base and an ordered list of decoded [name, value] pairs
const decode = (url: string) => {
  const [base, query = ''] = url.split('?')

  return {
    base,
    params: query.split('&').filter(Boolean).map((pair) => {
      const index = pair.indexOf('=')

      return [pair.slice(0, index), decodeURIComponent(pair.slice(index + 1))]
    })
  }
}

const RESULTS = 0
const FACETS = 1

const FACET_FIELDS = [
  ['facet.field', '{!ex=ptype}page_type'],
  ['facet.field', '{!ex=inv}investigation_ref'],
  ['facet.field', '{!ex=ins}instrument_ref'],
  ['facet.field', '{!ex=tar}target_ref']
]

const fqParams = (url: string) => decode(url).params.filter(([name]) => name === 'fq').map(([, value]) => value)

const titles = (options: { title: string }[]) => options.map(({ title }) => title)

describe('Solr logic contract', () => {
  beforeEach(() => {
    // The query code logs every request and response
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    mockedFetch.mockReset()
  })

  describe('URL parsing', () => {
    test('URL-1 selections are nested topic arrays; the keyword is kept as typed', () => {
      expect(parseCollectionsQuery(
        `?keyword=%20mars%20&page_types[0][topic]=target%20portal&targets[0][topic]=${MOON}&targets[1][topic]=${MARS}`
      )).toEqual({
        keyword: ' mars ',
        page_types: [{ topic: 'target portal' }],
        targets: [{ topic: MOON }, { topic: MARS }]
      })
    })

    test('URL-2 page_num, page_size and sort_key stay strings', () => {
      expect(parseCollectionsQuery('?page_num=3&page_size=25&sort_key=alpha')).toEqual({
        page_num: '3',
        page_size: '25',
        sort_key: 'alpha'
      })
    })

    test('URL-3 (known limit) a group index above 20 parses as an object, not an array', () => {
      expect(parseCollectionsQuery(`?targets[21][topic]=${MARS}`)).toEqual({
        targets: { 21: { topic: MARS } }
      })
    })
  })

  describe('Requests', () => {
    test('REQ-1 every page load makes 5 requests: results, facet counts, then 3 name lookups', async () => {
      const { requests } = await loadPage('')

      expect(requests.map((url) => decode(url))).toEqual([
        {
          base: SOLR,
          params: [['wt', 'json'], ['qt', 'keyword'], ['q', ''], ['start', '0'], ['rows', '10']]
        },
        {
          base: SOLR,
          params: [
            ['wt', 'json'], ['qt', 'keyword'], ['rows', '0'], ['facet', 'on'],
            ['facet.limit', '-1'], ['facet.sort', 'count'], ['q', ''],
            ...FACET_FIELDS
          ]
        },
        ...['Investigation', 'Instrument', 'Target'].map((dataClass) => ({
          base: SOLR,
          params: [['wt', 'json'], ['qt', 'keyword'], ['q', `data_class:${dataClass}`], ['fl', 'title,identifier'], ['rows', '10000']]
        }))
      ])
    })

    test('REQ-2 the keyword is trimmed and sent as typed (no wildcards) to both results and facets', async () => {
      const { requests } = await loadPage('?keyword=%20%20mars%20rover*%20')

      expect(decode(requests[RESULTS]).params).toContainEqual(['q', 'mars rover*'])
      expect(decode(requests[FACETS]).params).toContainEqual(['q', 'mars rover*'])
    })

    test('REQ-2 a blank keyword is sent as an empty q', async () => {
      const { requests } = await loadPage('?keyword=%20%20')

      expect(decode(requests[RESULTS]).params).toContainEqual(['q', ''])
      expect(decode(requests[FACETS]).params).toContainEqual(['q', ''])
    })

    test('REQ-3 page_num and page_size become start and rows; sort_key=alpha adds a title sort', async () => {
      const { requests } = await loadPage('?page_num=3&page_size=25&sort_key=alpha')

      expect(decode(requests[RESULTS]).params.slice(-3)).toEqual([['start', '50'], ['rows', '25'], ['sort', 'title asc']])
    })

    test('REQ-3 any other sort_key sends no sort (Solr relevance)', async () => {
      const { requests } = await loadPage('?sort_key=-score')

      expect(decode(requests[RESULTS]).params.map(([name]) => name)).not.toContain('sort')
    })

    test('REQ-4 one selection becomes one tagged fq that also matches the context product itself', async () => {
      const { requests } = await loadPage(`?targets[0][topic]=${MOON}`)

      const expected = [`{!tag=tar}target_ref:"${MOON}" OR identifier:"${MOON}"`]
      expect(fqParams(requests[RESULTS])).toEqual(expected)
      expect(fqParams(requests[FACETS])).toEqual(expected)
    })

    test('REQ-5 values in one group are ORed in a single fq', async () => {
      const { requests } = await loadPage(`?targets[0][topic]=${MOON}&targets[1][topic]=${MARS}`)

      expect(fqParams(requests[RESULTS])).toEqual([
        `{!tag=tar}target_ref:"${MOON}" OR identifier:"${MOON}" OR target_ref:"${MARS}" OR identifier:"${MARS}"`
      ])
    })

    test('REQ-6 groups are ANDed (one fq each) in a fixed order, whatever the URL order', async () => {
      const { requests } = await loadPage(
        `?targets[0][topic]=${MOON}&instruments[0][topic]=${LOLA}&investigations[0][topic]=${LRO}&page_types[0][topic]=data`
      )

      const expected = [
        '{!tag=ptype}page_type:"data" OR identifier:"data"',
        `{!tag=inv}investigation_ref:"${LRO}" OR identifier:"${LRO}"`,
        `{!tag=ins}instrument_ref:"${LOLA}" OR identifier:"${LOLA}"`,
        `{!tag=tar}target_ref:"${MOON}" OR identifier:"${MOON}"`
      ]
      expect(fqParams(requests[RESULTS])).toEqual(expected)
      expect(fqParams(requests[FACETS])).toEqual(expected)
    })

    test('REQ-7 each facet field excludes only its own group, and all four excludes are always sent', async () => {
      const { requests } = await loadPage(`?targets[0][topic]=${MOON}`)

      expect(decode(requests[FACETS]).params.filter(([name]) => name === 'facet.field')).toEqual(FACET_FIELDS)
    })

    test('REQ-8 a page type value is sent exactly as in the URL (Solr matches it case-insensitively)', async () => {
      const { requests } = await loadPage('?page_types[0][topic]=target%20portal')

      expect(fqParams(requests[RESULTS])).toEqual([
        '{!tag=ptype}page_type:"target portal" OR identifier:"target portal"'
      ])
    })

    test('CASE-H1 the home search hand-off (home-search.md "Clicking Search") produces these filters', async () => {
      const { requests } = await loadPage(
        `?keyword=moon&targets[0][topic]=${MOON}&investigations[0][topic]=${LRO}&page_types[0][topic]=data`
      )

      expect(decode(requests[RESULTS]).params).toEqual([
        ['wt', 'json'], ['qt', 'keyword'], ['q', 'moon'],
        ['fq', '{!tag=ptype}page_type:"data" OR identifier:"data"'],
        ['fq', `{!tag=inv}investigation_ref:"${LRO}" OR identifier:"${LRO}"`],
        ['fq', `{!tag=tar}target_ref:"${MOON}" OR identifier:"${MOON}"`],
        ['start', '0'], ['rows', '10']
      ])
    })
  })

  describe('Facet lists', () => {
    test('LIST-1 values are ordered by count, most first; equal counts by display name', async () => {
      const { facet } = await loadPage('', { target_ref: [VENUS, 5, MOON, 9, MARS, 5] })

      expect(titles(facet('Targets'))).toEqual(['Moon', 'Mars', 'Venus'])
    })

    test('LIST-2 a value with no reference title is not shown (e.g. an instrument host LID in target_ref)', async () => {
      const { facet } = await loadPage('', { target_ref: [MOON, 9, LRO_HOST, 7] })

      expect(titles(facet('Targets'))).toEqual(['Moon'])
    })

    test('LIST-3 names are looked up by LID; the value keeps any ::version suffix', async () => {
      const { facet } = await loadPage('', { target_ref: [`${MARS}::1.3`, 4] })

      expect(facet('Targets')).toEqual([
        expect.objectContaining({
          title: 'Mars',
          links: { apply: `?&targets[0][topic]=${MARS}::1.3` }
        })
      ])
    })

    test('LIST-4 page type values are shown as returned by Solr (lowercase, no name lookup)', async () => {
      const { facet } = await loadPage('', { page_type: ['data', 11961, 'target portal', 1566] })

      expect(titles(facet('PageTypes'))).toEqual(['data', 'target portal'])
    })

    test('LIST-5 a selected value Solr does not return is still listed: count 0, applied, with a remove link', async () => {
      // SEARCH-FACETS Mars + LRO case: no matches, so Solr returns neither value
      const { facet } = await loadPage(
        `?targets[0][topic]=${MARS}&investigations[0][topic]=${LRO}`,
        {
          target_ref: [MOON, 925],
          investigation_ref: [MRO, 12]
        }
      )

      expect(facet('Targets')[0]).toMatchObject({
        title: 'Mars',
        count: '0',
        applied: true,
        links: { remove: `?&investigations[0][topic]=${LRO}` }
      })

      expect(facet('Investigations')[0]).toMatchObject({
        title: 'Lunar Reconnaissance Orbiter',
        count: '0',
        applied: true,
        links: { remove: `?&targets[0][topic]=${MARS}` }
      })
    })

    test('LIST-6 selected values are listed first, then the rest by count', async () => {
      const { facet } = await loadPage(`?targets[0][topic]=${VENUS}`, { target_ref: [MOON, 9, MARS, 5, VENUS, 1] })

      expect(titles(facet('Targets'))).toEqual(['Venus', 'Moon', 'Mars'])
    })

    test('LIST-7 (open question) with only Target Portal selected, the target, investigation and instrument lists are empty', async () => {
      // Target Portal records have no *_ref fields, so Solr returns nothing to count
      // for these three facets. See "Open questions" in docs/solr-contract.md.
      const { facet } = await loadPage('?keyword=mars&page_types[0][topic]=target%20portal', {
        page_type: ['data', 2217, 'target portal', 10],
        investigation_ref: [],
        instrument_ref: [],
        target_ref: []
      })

      expect(facet('Targets')).toEqual([])
      expect(facet('Investigations')).toEqual([])
      expect(facet('Instruments')).toEqual([])
      expect(facet('PageTypes')[0]).toMatchObject({
        title: 'target portal',
        applied: true
      })
    })
  })

  describe('Links (checkbox click → next URL)', () => {
    test('LINK-1 an unselected value links to the current selections plus itself, in fixed group order', async () => {
      const { facet } = await loadPage(`?targets[0][topic]=${MOON}`, { investigation_ref: [LRO, 925] })

      expect(facet('Investigations')[0].links).toEqual({
        apply: `?&investigations[0][topic]=${LRO}&targets[0][topic]=${MOON}`
      })
    })

    test('LINK-2 a selected value links to the current selections minus itself, reindexed', async () => {
      const { facet } = await loadPage(
        `?targets[0][topic]=${MOON}&targets[1][topic]=${MARS}`,
        { target_ref: [MOON, 1587, MARS, 2556] }
      )

      expect(facet('Targets').find(({ title }) => title === 'Moon')!.links).toEqual({
        remove: `?&targets[0][topic]=${MARS}`
      })
    })

    test('LINK-3 links never carry the keyword, page_num, page_size or sort_key', async () => {
      const { facet } = await loadPage('?keyword=moon&page_num=2&page_size=25&sort_key=alpha', { target_ref: [MOON, 9] })

      expect(facet('Targets')[0].links).toEqual({ apply: `?&targets[0][topic]=${MOON}` })
    })

    test('LINK-4 removing the last selection links back to a page with no filters', async () => {
      const { facet } = await loadPage(`?targets[0][topic]=${MOON}`, { target_ref: [MOON, 1587] })

      expect(facet('Targets')[0].links).toEqual({ remove: '?' })
    })
  })
})
