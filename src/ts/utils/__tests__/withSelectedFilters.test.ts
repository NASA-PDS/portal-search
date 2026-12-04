import {
  convertPdsFacetDataToAppFacetData,
  mapFilterIdsToName,
  withSelectedFilters
} from '../pds/searchUtils'
import { PdsCmrParams } from '../../../types/global'
import { IdentifierNameDoc } from '../../../types/solrSearchResponse'

const MARS = 'urn:nasa:pds:context:target:planet.mars'
const MOON = 'urn:nasa:pds:context:target:satellite.earth.moon'
const VENUS = 'urn:nasa:pds:context:target:planet.venus'
const LRO = 'urn:nasa:pds:context:investigation:mission.lunar_reconnaissance_orbiter'
const MRO = 'urn:nasa:pds:context:investigation:mission.mars_reconnaissance_orbiter'

// Reference-data doc as the name lookups receive it; only identifier and title are read
const nameDoc = (identifier: string, title: string): IdentifierNameDoc => ({
  identifier: [identifier],
  title: [title],
  investigation_name: [],
  instrument_name: [],
  target_name: []
})

const targetNames = [
  nameDoc(MARS, 'Mars'),
  nameDoc(MOON, 'Moon'),
  nameDoc(VENUS, 'Venus')
]

const investigationNames = [
  nameDoc(LRO, 'Lunar Reconnaissance Orbiter'),
  nameDoc(MRO, 'Mars Reconnaissance Orbiter')
]

const childrenOf = (
  facetData: ReturnType<typeof convertPdsFacetDataToAppFacetData>,
  title: string
) => facetData.feed.facets.children.find((group) => group.title === title)!.children

describe('withSelectedFilters', () => {
  test('returns the options unchanged when nothing is selected', () => {
    const options = mapFilterIdsToName([MARS, '5', MOON, '3'], targetNames)

    expect(withSelectedFilters(options, undefined, targetNames)).toBe(options)
    expect(withSelectedFilters(options, [], targetNames)).toBe(options)
  })

  test('adds a selected value Solr did not return, with a count of 0 and its display name', () => {
    const options = mapFilterIdsToName([MOON, '3'], targetNames)

    expect(withSelectedFilters(options, [{ topic: MARS }], targetNames)).toEqual([
      {
        name: 'Mars',
        identifier: MARS,
        count: '0'
      },
      {
        name: 'Moon',
        identifier: MOON,
        count: '3'
      }
    ])
  })

  test('falls back to the identifier when no display name is known', () => {
    expect(withSelectedFilters([], [{ topic: 'Unknown Type' }])).toEqual([
      {
        name: 'Unknown Type',
        identifier: 'Unknown Type',
        count: '0'
      }
    ])
  })

  test('lists selected values first, then the rest in their existing order', () => {
    const options = mapFilterIdsToName([MOON, '9', VENUS, '7', MARS, '2'], targetNames)

    expect(withSelectedFilters(options, [{ topic: MARS }], targetNames)
      .map(({ name }) => name)).toEqual(['Mars', 'Moon', 'Venus'])
  })

  test('does not duplicate a selected value Solr did return', () => {
    const options = mapFilterIdsToName([MARS, '4'], targetNames)

    expect(withSelectedFilters(options, [{ topic: MARS }], targetNames)).toEqual([
      {
        name: 'Mars',
        identifier: MARS,
        count: '4'
      }
    ])
  })
})

// Regression: select Moon and Mars, select LRO, then deselect Moon. Mars + LRO
// has no matches, so Solr omits Mars from the target facet (which ignores the
// target filter but applies LRO) and LRO from the investigation facet (which
// ignores the investigation filter but applies Mars). Both must stay listed
// as applied, with remove links, while their filters are still in the URL.
describe('selected filters with zero matches', () => {
  const buildFacets = (
    targetFacet: string[],
    investigationFacet: string[],
    params: Partial<PdsCmrParams>
  ) => convertPdsFacetDataToAppFacetData(
    [],
    withSelectedFilters(
      mapFilterIdsToName(investigationFacet, investigationNames),
      params.investigations,
      investigationNames
    ),
    [],
    withSelectedFilters(
      mapFilterIdsToName(targetFacet, targetNames),
      params.targets,
      targetNames
    ),
    params as PdsCmrParams
  )

  test('Moon + Mars with LRO: Mars stays listed even though LRO has no Mars data', () => {
    const params = {
      targets: [{ topic: MOON }, { topic: MARS }],
      investigations: [{ topic: LRO }]
    }

    // Live Solr omits Mars here: the target facet counts only LRO records
    const facets = buildFacets([MOON, '925'], [LRO, '925', MRO, '12'], params)
    const mars = childrenOf(facets, 'Targets').find(({ title }) => title === 'Mars')

    expect(mars).toMatchObject({
      applied: true,
      count: '0',
      // Links keep the selection order: targets were picked first (LINK-3)
      links: { remove: `?&targets[0][topic]=${MOON}&investigations[0][topic]=${LRO}` }
    })
  })

  test('Mars with LRO after deselecting Moon: both selections keep their remove links', () => {
    const params = {
      targets: [{ topic: MARS }],
      investigations: [{ topic: LRO }]
    }

    // No results: Solr returns neither Mars nor LRO
    const facets = buildFacets([MOON, '925'], [MRO, '12'], params)

    expect(childrenOf(facets, 'Targets')[0]).toMatchObject({
      title: 'Mars',
      applied: true,
      count: '0',
      links: { remove: `?&investigations[0][topic]=${LRO}` }
    })

    expect(childrenOf(facets, 'Investigations')[0]).toMatchObject({
      title: 'Lunar Reconnaissance Orbiter',
      applied: true,
      count: '0',
      links: { remove: `?&targets[0][topic]=${MARS}` }
    })
  })
})
