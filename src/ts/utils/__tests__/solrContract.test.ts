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
const SUN = 'urn:nasa:pds:context:target:star.sun'
const LRO_HOST = 'urn:nasa:pds:context:instrument_host:spacecraft.lro'
const LRO = 'urn:nasa:pds:context:investigation:mission.lunar_reconnaissance_orbiter'
const MRO = 'urn:nasa:pds:context:investigation:mission.mars_reconnaissance_orbiter'
const MSL = 'urn:nasa:pds:context:investigation:mission.mars_science_laboratory'
const M2020 = 'urn:nasa:pds:context:investigation:mission.mars2020'
const LOLA = 'urn:nasa:pds:context:instrument:lro.lola'
const SHERLOC = 'urn:nasa:pds:context:instrument:mars2020.sherloc'
const CHEMCAM = 'urn:nasa:pds:context:instrument:chemcam_libs.msl'

type PortalClass = 'Investigation' | 'Instrument' | 'Target'

// Reference data: the only source of display names
const REFERENCE: Record<PortalClass, [string, string][]> = {
  Target: [[MOON, 'Moon'], [MARS, 'Mars'], [VENUS, 'Venus'], [SUN, 'Sun']],
  Investigation: [
    [LRO, 'Lunar Reconnaissance Orbiter'],
    [MRO, 'Mars Reconnaissance Orbiter'],
    [MSL, 'Mars Science Laboratory'],
    [M2020, 'Mars 2020']
  ],
  Instrument: [[LOLA, 'Lunar Orbiter Laser Altimeter'], [SHERLOC, 'SHERLOC'], [CHEMCAM, 'ChemCam LIBS']]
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

// Solr facet_fields: field (or key) → [value, count, value, count, …]
type FacetFields = Record<string, (string | number)[]>

const solrResponse = (body: object) => ({
  status: 200,
  json: async () => body,
  clone() {
    return this
  }
})

const facetResponse = (facetFields: FacetFields) => solrResponse({
  responseHeader: {},
  response: {
    numFound: 0,
    start: 0,
    docs: []
  },
  facet_counts: { facet_fields: facetFields }
})

const referenceResponse = (dataClass: PortalClass) => solrResponse({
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
 * `facetFields` answers the facet request; `portals` answers the portal
 * request of each class (REQ-11).
 */
const loadPage = async (
  url: string,
  facetFields: FacetFields = {},
  portals: Partial<Record<PortalClass, FacetFields>> = {}
) => {
  const requests: string[] = []

  mockedFetch.mockImplementation(async (requestUrl: string) => {
    requests.push(requestUrl)

    const lookupClass = /[?&]q=data_class:(\w+)/.exec(requestUrl)?.[1] as PortalClass | undefined
    if (lookupClass) return referenceResponse(lookupClass)

    const portalClass = /[?&]fq=data_class%3A(\w+)/.exec(requestUrl)?.[1] as PortalClass | undefined
    if (portalClass) return facetResponse(portals[portalClass] ?? {})

    if (requestUrl.includes('facet=on')) return facetResponse(facetFields)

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
const PORTALS: Record<PortalClass, number> = {
  Investigation: 2,
  Instrument: 3,
  Target: 4
}

const FACET_BASE = [
  ['wt', 'json'], ['qt', 'keyword'], ['rows', '0'], ['facet', 'on'],
  ['facet.limit', '-1'], ['facet.sort', 'count']
]

const paramValues = (url: string, name: string) => decode(url).params
  .filter(([paramName]) => paramName === name)
  .map(([, value]) => value)

const fqParams = (url: string) => paramValues(url, 'fq')
const facetFieldParams = (url: string) => paramValues(url, 'facet.field')

const titles = (options: { title: string }[]) => options.map(({ title }) => title)
const counted = (options: FacetOption[]) => options.map(({ title, count }) => `${title} (${count})`)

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

    test('URL-4 the parsed params keep the groups in URL (selection) order', () => {
      expect(Object.keys(parseCollectionsQuery(
        `?targets[0][topic]=${MOON}&page_types[0][topic]=data&investigations[0][topic]=${LRO}`
      ))).toEqual(['targets', 'page_types', 'investigations'])
    })
  })

  describe('Requests', () => {
    test('REQ-1 every page load makes 8 requests: results, facets, 3 portal counts, then 3 name lookups', async () => {
      const { requests } = await loadPage('')

      expect(requests.map((url) => decode(url))).toEqual([
        {
          base: SOLR,
          params: [['wt', 'json'], ['qt', 'keyword'], ['q', ''], ['start', '0'], ['rows', '10']]
        },
        {
          base: SOLR,
          params: [
            ...FACET_BASE, ['q', ''],
            ['facet.field', 'page_type'],
            ['facet.field', 'investigation_ref'],
            ['facet.field', 'instrument_ref'],
            ['facet.field', 'target_ref']
          ]
        },
        ...['Investigation', 'Instrument', 'Target'].map((dataClass) => ({
          base: SOLR,
          params: [...FACET_BASE, ['q', ''], ['fq', `data_class:${dataClass}`], ['facet.field', 'lid']]
        })),
        ...['Investigation', 'Instrument', 'Target'].map((dataClass) => ({
          base: SOLR,
          params: [['wt', 'json'], ['qt', 'keyword'], ['q', `data_class:${dataClass}`], ['fl', 'title,identifier'], ['rows', '10000']]
        }))
      ])
    })

    test('REQ-2 the keyword is trimmed and sent as typed (no wildcards) to the results, facet and portal requests', async () => {
      const { requests } = await loadPage('?keyword=%20%20mars%20rover*%20')

      requests.slice(0, 5).forEach((url) => {
        expect(decode(url).params).toContainEqual(['q', 'mars rover*'])
      })
    })

    test('REQ-2 a blank keyword is sent as an empty q', async () => {
      const { requests } = await loadPage('?keyword=%20%20')

      requests.slice(0, 5).forEach((url) => {
        expect(decode(url).params).toContainEqual(['q', ''])
      })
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

    test('REQ-6 groups are ANDed (one fq each) in a fixed order, whatever the URL order, in every filtered request', async () => {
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
      expect(fqParams(requests[PORTALS.Target])).toEqual(['data_class:Target', ...expected])
    })

    test('REQ-9 every group, page type included, is counted against every filter', async () => {
      const { requests } = await loadPage(`?page_types[0][topic]=data&targets[0][topic]=${MOON}`)

      expect(facetFieldParams(requests[FACETS])).toEqual(expect.arrayContaining([
        'page_type', 'investigation_ref', 'instrument_ref', 'target_ref'
      ]))
    })

    test('REQ-8 a page type value is sent exactly as in the URL (Solr matches it case-insensitively)', async () => {
      const { requests } = await loadPage('?page_types[0][topic]=target%20portal')

      expect(fqParams(requests[RESULTS])).toEqual([
        '{!tag=ptype}page_type:"target portal" OR identifier:"target portal"'
      ])
    })

    test('REQ-10 a selected group gets a frozen list that excludes itself and every group selected after it', async () => {
      const { requests } = await loadPage(
        `?investigations[0][topic]=${MSL}&instruments[0][topic]=${SHERLOC}`
      )

      expect(facetFieldParams(requests[FACETS])).toEqual([
        'page_type',
        'investigation_ref',
        '{!ex=inv,ins key=frozen.investigation_ref}investigation_ref',
        'instrument_ref',
        '{!ex=ins key=frozen.instrument_ref}instrument_ref',
        'target_ref'
      ])
    })

    test('REQ-10 the frozen excludes follow the URL order, not the fixed group order', async () => {
      const { requests } = await loadPage(
        `?instruments[0][topic]=${SHERLOC}&investigations[0][topic]=${MSL}`
      )

      expect(facetFieldParams(requests[FACETS])).toEqual([
        'page_type',
        'investigation_ref',
        '{!ex=inv key=frozen.investigation_ref}investigation_ref',
        'instrument_ref',
        '{!ex=ins,inv key=frozen.instrument_ref}instrument_ref',
        'target_ref'
      ])
    })

    test('REQ-10 page type is frozen like the other groups and counts in the selection order', async () => {
      const { requests } = await loadPage(`?page_types[0][topic]=target%20portal&targets[0][topic]=${SUN}`)

      expect(facetFieldParams(requests[FACETS])).toEqual(expect.arrayContaining([
        '{!ex=ptype,tar key=frozen.page_type}page_type',
        '{!ex=tar key=frozen.target_ref}target_ref'
      ]))
    })

    test('REQ-11 each portal class is counted on lid, with the same keyword, filters and frozen excludes', async () => {
      const { requests } = await loadPage(`?keyword=sun&targets[0][topic]=${SUN}`)

      expect(decode(requests[PORTALS.Target]).params).toEqual([
        ...FACET_BASE, ['q', 'sun'],
        ['fq', 'data_class:Target'],
        ['fq', `{!tag=tar}target_ref:"${SUN}" OR identifier:"${SUN}"`],
        ['facet.field', 'lid'],
        ['facet.field', '{!ex=tar key=frozen.lid}lid']
      ])

      // Groups with no selections get no frozen field
      expect(facetFieldParams(requests[PORTALS.Investigation])).toEqual(['lid'])
      expect(facetFieldParams(requests[PORTALS.Instrument])).toEqual(['lid'])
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

    test('LIST-4 page type values are passed on as returned by Solr (lowercase, no name lookup)', async () => {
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
      const targets = [MOON, 9, MARS, 5, VENUS, 1]
      const { facet } = await loadPage(`?targets[0][topic]=${VENUS}`, {
        target_ref: targets,
        'frozen.target_ref': targets
      })

      expect(titles(facet('Targets'))).toEqual(['Venus', 'Moon', 'Mars'])
    })

    test('LIST-7 a count adds the portal itself to the records that refer to the value', async () => {
      const { facet } = await loadPage('', { target_ref: [MOON, 1587, SUN, 173] }, { Target: { lid: [MOON, 1, SUN, 1, VENUS, 1] } })

      expect(counted(facet('Targets'))).toEqual(['Moon (1588)', 'Sun (174)', 'Venus (1)'])
    })

    test('LIST-9 a frozen group keeps its values; ones with no current results show 0', async () => {
      const { facet } = await loadPage(`?targets[0][topic]=${MOON}&investigations[0][topic]=${LRO}`, {
        target_ref: [MOON, 925],
        'frozen.target_ref': [MARS, 2556, MOON, 925, VENUS, 40],
        investigation_ref: [LRO, 925],
        'frozen.investigation_ref': [LRO, 925, MRO, 3]
      })

      expect(counted(facet('Targets'))).toEqual(['Moon (925)', 'Mars (0)', 'Venus (0)'])
      expect(counted(facet('Investigations'))).toEqual(['Lunar Reconnaissance Orbiter (925)', 'Mars Reconnaissance Orbiter (0)'])
    })

    test('LIST-10 a selected page type freezes the Page Types list; the others show 0', async () => {
      const { facet } = await loadPage('?page_types[0][topic]=target%20portal', {
        page_type: ['target portal', 1566],
        'frozen.page_type': ['data', 11961, 'target portal', 1566, 'resource', 1417]
      })

      expect(counted(facet('PageTypes'))).toEqual(['target portal (1566)', 'data (0)', 'resource (0)'])
    })

    test('CASE-P1 (LIST-8) with only Target Portal selected, Targets lists the portals\' targets', async () => {
      // Target Portal records have no *_ref fields (S-5); they are counted by lid (REQ-11)
      const { facet } = await loadPage('?page_types[0][topic]=target%20portal', {
        page_type: ['data', 11961, 'target portal', 1566]
      }, { Target: { lid: [SUN, 1, MOON, 1] } })

      expect(counted(facet('Targets'))).toEqual(['Moon (1)', 'Sun (1)'])
      expect(facet('Investigations')).toEqual([])
      expect(facet('Instruments')).toEqual([])
    })

    test('CASE-P2 (LIST-7) Sun counts the records that refer to it plus its Target Portal', async () => {
      const { facet } = await loadPage(`?targets[0][topic]=${SUN}`, {
        page_type: ['data', 155, 'target portal', 1],
        target_ref: [SUN, 173],
        'frozen.target_ref': [MOON, 1587, SUN, 173]
      }, {
        Target: {
          lid: [SUN, 1],
          'frozen.lid': [MOON, 1, SUN, 1]
        }
      })

      expect(counted(facet('Targets'))).toEqual(['Sun (174)', 'Moon (0)'])
      expect(counted(facet('PageTypes'))).toEqual(['data (155)', 'target portal (1)'])
    })

    test('CASE-P3 Target Portal, then Sun: Targets stays frozen to the portals\' targets', async () => {
      const { facet } = await loadPage(`?page_types[0][topic]=target%20portal&targets[0][topic]=${SUN}`, {
        page_type: ['data', 155, 'target portal', 1]
      }, {
        Target: {
          lid: [SUN, 1],
          'frozen.lid': [MOON, 1, SUN, 1, VENUS, 1]
        }
      })

      expect(counted(facet('Targets'))).toEqual(['Sun (1)', 'Moon (0)', 'Venus (0)'])
    })

    test('CASE-119 scenario 3: investigations MSL + Mars 2020, then SHERLOC', async () => {
      const { facet } = await loadPage(
        `?investigations[0][topic]=${MSL}&investigations[1][topic]=${M2020}&instruments[0][topic]=${SHERLOC}`,
        {
          investigation_ref: [M2020, 18],
          'frozen.investigation_ref': [LRO, 929, M2020, 197, MSL, 187],
          instrument_ref: [SHERLOC, 18],
          'frozen.instrument_ref': [CHEMCAM, 26, SHERLOC, 25],
          target_ref: [MARS, 18]
        }
      )

      // Investigations stays fully populated: the selected ones first, the rest at 0
      expect(counted(facet('Investigations'))).toEqual([
        'Mars 2020 (18)', 'Mars Science Laboratory (0)', 'Lunar Reconnaissance Orbiter (0)'
      ])

      expect(facet('Investigations').filter(({ applied }) => applied).length).toBe(2)

      // Instruments: only those of MSL or Mars 2020, SHERLOC selected
      expect(counted(facet('Instruments'))).toEqual(['SHERLOC (18)', 'ChemCam LIBS (0)'])

      // Targets is open: only values with results
      expect(counted(facet('Targets'))).toEqual(['Mars (18)'])
    })
  })

  describe('Links (checkbox click → next URL)', () => {
    test('LINK-1 an unselected value links to the current selections plus itself, its group added last', async () => {
      const { facet } = await loadPage(`?targets[0][topic]=${MOON}`, { investigation_ref: [LRO, 925] })

      expect(facet('Investigations')[0].links).toEqual({
        apply: `?&targets[0][topic]=${MOON}&investigations[0][topic]=${LRO}`
      })
    })

    test('LINK-2 a selected value links to the current selections minus itself, reindexed', async () => {
      const targets = [MOON, 1587, MARS, 2556]
      const { facet } = await loadPage(
        `?targets[0][topic]=${MOON}&targets[1][topic]=${MARS}`,
        {
          target_ref: targets,
          'frozen.target_ref': targets
        }
      )

      expect(facet('Targets').find(({ title }) => title === 'Moon')!.links).toEqual({
        remove: `?&targets[0][topic]=${MARS}`
      })
    })

    test('LINK-3 links keep the selection order of the URL', async () => {
      const { facet } = await loadPage(`?investigations[0][topic]=${LRO}&targets[0][topic]=${MOON}`, {
        target_ref: [MOON, 925],
        'frozen.target_ref': [MOON, 925, MARS, 1]
      })

      expect(facet('Targets').find(({ title }) => title === 'Mars')!.links).toEqual({
        apply: `?&investigations[0][topic]=${LRO}&targets[0][topic]=${MOON}&targets[1][topic]=${MARS}`
      })
    })

    test('LINK-3 links never carry the keyword, page_num, page_size or sort_key', async () => {
      const { facet } = await loadPage('?keyword=moon&page_num=2&page_size=25&sort_key=alpha', { target_ref: [MOON, 9] })

      expect(facet('Targets')[0].links).toEqual({ apply: `?&targets[0][topic]=${MOON}` })
    })

    test('LINK-4 removing the last selection links back to a page with no filters', async () => {
      const { facet } = await loadPage(`?targets[0][topic]=${MOON}`, {
        target_ref: [MOON, 1587],
        'frozen.target_ref': [MOON, 1587]
      })

      expect(facet('Targets')[0].links).toEqual({ remove: '?' })
    })

    test('LINK-1 page type is multi-select: another page type is added to the selected one', async () => {
      const { facet } = await loadPage(`?page_types[0][topic]=data&targets[0][topic]=${MOON}`, {
        page_type: ['data', 1407],
        'frozen.page_type': ['data', 1407, 'resource', 155]
      })

      const pageTypes = facet('PageTypes')
      expect(pageTypes.find(({ title }) => title === 'resource')!.links).toEqual({
        apply: `?&page_types[0][topic]=data&page_types[1][topic]=resource&targets[0][topic]=${MOON}`
      })

      expect(pageTypes.find(({ title }) => title === 'data')!.links).toEqual({
        remove: `?&targets[0][topic]=${MOON}`
      })
    })
  })
})
